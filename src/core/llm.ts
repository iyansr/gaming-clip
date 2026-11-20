import { tmpdir } from "node:os";

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicClient } from "@anvia/anthropic";
import { defineCompletionModelControls, generateCompletion, type JsonObject } from "@anvia/core/completion";
import { OpenAIClient } from "@anvia/openai";

import { type LlmConfig, type LlmTask, getLlm } from "./settings";

export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

const REQUEST_TIMEOUT_MS = 120_000;
/** A headless coding-agent CLI starts a whole session per call, so it gets more time than an API call. */
const COMMAND_TIMEOUT_MS = 300_000;
const BODY_EXCERPT = 300;
/**
 * Output budget of an Anthropic call. Messages requires max_tokens and Anvia's Anthropic client fills in 1024, which
 * cut AI edits of 8+ items mid-JSON. OpenAI-compatible calls send no limit (the server's own maximum applies), since
 * some compatible servers reject a larger max_tokens than they support.
 */
const ANTHROPIC_MAX_TOKENS = 8192;
/**
 * With an effort level the model thinks first, and thinking tokens count against max_tokens, so 8192 could be eaten
 * before the JSON starts. 16000 is the largest value the Anthropic SDK still sends without streaming: above ~21000 it
 * refuses a non-streaming request outright (it assumes it could run past 10 minutes).
 */
const ANTHROPIC_MAX_TOKENS_THINKING = 16_000;
/**
 * Thinking budget per level for older Claude models (4.5 and before), which only know manual extended thinking and
 * reject `output_config.effort`. Each leaves at least 4000 tokens of ANTHROPIC_MAX_TOKENS_THINKING for the answer.
 */
const ANTHROPIC_THINKING_BUDGET = { low: 2048, medium: 4096, high: 8192, max: 12_000 } as const;
/**
 * The 400 an older Claude model returns for adaptive thinking or the effort parameter (seen: "adaptive thinking is
 * not supported on this model", "This model does not support the effort parameter."). Newer models reject manual
 * thinking instead, so adaptive goes first and manual is the fallback.
 */
const OLD_THINKING_MODEL = /adaptive thinking is not supported|does not support the effort parameter/i;

/** The model stopped at the output limit: the JSON is incomplete, and asking again gives the same cut. */
export class LlmTruncatedError extends Error {
  override name = "LlmTruncatedError";
}

/** End index of the balanced `{...}` that starts at `start`, or -1. Braces inside JSON strings do not count. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Models wrap JSON in a code fence or a sentence of prose; take the fenced or embedded object. A model sometimes
 * writes invalid JSON (unquoted times like 13:03.8, or `2*60+...` cut off mid-object), notices, and writes a corrected
 * object on a new line ("Wait, I must give valid JSON only..."). So objects that start a line are tried last first,
 * then the outermost braces. Only line-start objects: an indented `{` is a nested item of a pretty-printed answer.
 */
function parseJsonAnswer(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```/.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch (error) {
    // The whole answer, not just the first fence: the corrected object can sit in a second fence.
    const starts: number[] = [];
    for (let i = trimmed.indexOf("{"); i >= 0; i = trimmed.indexOf("{", i + 1)) {
      if (i === 0 || trimmed[i - 1] === "\n") starts.push(i);
    }
    for (const start of starts.toReversed()) {
      const end = objectEnd(trimmed, start);
      if (end < 0) continue;
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // An earlier object may be the valid one.
      }
    }
    const open = candidate.indexOf("{");
    const close = candidate.lastIndexOf("}");
    if (open < 0 || close <= open) throw error;
    return JSON.parse(candidate.slice(open, close + 1));
  }
}

/**
 * Ask through LLM_COMMAND: the prompt goes to the command's stdin, its stdout is the answer.
 * Runs in the temp dir so a coding-agent CLI does not load this repository's instructions.
 */
async function askCommand(llm: LlmConfig, messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  const { command } = llm;
  const timeout = AbortSignal.timeout(COMMAND_TIMEOUT_MS);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  // POSIX: own process group, since a compound command (`a | b`, `cd x && cli`) leaves grandchildren
  // holding the stdout pipe, so stopping must kill the whole group, not just `sh`.
  // Windows: cmd.exe gets the command verbatim (`/s` strips the outer quotes) and `taskkill /T` kills the tree.
  const windows = process.platform === "win32";
  const proc = Bun.spawn(windows ? ["cmd.exe", "/d", "/s", "/c", `"${command}"`] : ["sh", "-c", command], {
    cwd: tmpdir(),
    stdin: new Blob([messages.map((message) => message.content).join("\n\n")]),
    stdout: "pipe",
    stderr: "pipe",
    ...(windows ? { windowsVerbatimArguments: true, windowsHide: true } : { detached: true }),
  });
  const killGroup = () => {
    if (windows) {
      Bun.spawn(["taskkill", "/T", "/F", "/PID", String(proc.pid)], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      return;
    }
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  };
  stop.addEventListener("abort", killGroup, { once: true });
  let stdout: string;
  let stderr: string;
  let exitCode: number;
  try {
    [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
  } finally {
    stop.removeEventListener("abort", killGroup);
  }
  signal?.throwIfAborted();
  if (timeout.aborted) throw new Error(`LLM command timed out after ${COMMAND_TIMEOUT_MS / 1000}s`);
  if (exitCode !== 0) {
    const excerpt = (stderr.trim() || stdout.trim()).slice(-BODY_EXCERPT);
    throw new Error(`LLM command exited with code ${exitCode}${excerpt ? `: ${excerpt}` : ""}`);
  }
  if (stdout.trim() === "") throw new Error("LLM command printed nothing on stdout");
  return stdout;
}

/**
 * Ask the model of `task` for a JSON answer: through the AI app command (LLM_COMMAND or a settings preset) when one
 * is chosen, otherwise through the OpenAI/Claude-compatible endpoint. A malformed answer (seen in practice: an
 * unescaped quote in a title) is asked for once more. Throws on transport errors and on a second unparsable answer.
 */
export async function chatJson(task: LlmTask, messages: ChatMessage[], signal?: AbortSignal): Promise<unknown> {
  return askJson(getLlm(task), messages, signal);
}

async function askJson(llm: LlmConfig, messages: ChatMessage[], signal?: AbortSignal): Promise<unknown> {
  const ask = llm.command ? askCommand : askEndpoint;
  try {
    return parseJsonAnswer(await ask(llm, messages, signal));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return parseJsonAnswer(await ask(llm, messages, signal));
  }
}

/**
 * Reasoning-effort values sent to each API. Anvia rejects a control value its model does not declare, and it only
 * knows its own model list, so a custom model name (a gateway, a local server) needs the control declared here.
 * Anthropic's output_config.effort takes low, medium, high and max. Chat Completions' reasoning_effort has no "max"
 * on most models (it errors there), so "max" is sent as "high".
 */
const ANTHROPIC_EFFORTS = ["low", "medium", "high", "max"] as const;
const OPENAI_EFFORTS = ["low", "medium", "high"] as const;
const effortControls = (options: readonly string[]) =>
  defineCompletionModelControls({
    reasoningEffort: { type: "select", label: "Reasoning effort", options },
  });

/** Ask through Anvia: an OpenAI-compatible (Chat Completions) or Anthropic-compatible (Messages) API. */
async function askEndpoint(llm: LlmConfig, messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  if ((llm.mode !== "openai" && llm.mode !== "anthropic") || !llm.model)
    throw new Error("The highlight AI is not set up: open Settings and choose a model");
  const effort = llm.effort === "auto" ? undefined : llm.effort;
  // Thinking takes far longer than a plain answer, so it gets the same budget as a headless coding-agent CLI.
  const timeoutMs = effort ? COMMAND_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  // The SDKs refuse an empty key; local servers (Ollama, LM Studio) ignore whatever is sent.
  const client = { apiKey: llm.apiKey || "none", ...(llm.baseUrl ? { baseUrl: llm.baseUrl } : {}) };
  const request = {
    instructions: messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n"),
    prompt: messages
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join("\n\n"),
    abortSignal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  };
  const complete = async (
    model: Parameters<typeof generateCompletion>[0]["model"],
    options: { maxTokens?: number; reasoningEffort?: string; providerOptions?: JsonObject } = {},
  ): Promise<string> => {
    const { maxTokens, reasoningEffort, providerOptions } = options;
    const result = await generateCompletion({
      ...request,
      model,
      ...(maxTokens ? { maxTokens } : {}),
      ...(reasoningEffort ? { controls: { reasoningEffort } } : {}),
      ...(providerOptions ? { providerOptions } : {}),
    });
    if (result.finishReason === "length")
      throw new LlmTruncatedError("The AI answer was cut off at the model's output limit");
    return result.text;
  };
  try {
    if (llm.provider === "anthropic") {
      // The Anthropic SDK sends the key as `Authorization: Bearer`. Claude-compatible gateways
      // commonly check `x-api-key` instead, so a custom base URL gets both headers.
      const anthropic = llm.baseUrl
        ? new AnthropicClient({
            client: new Anthropic({
              apiKey: client.apiKey,
              baseURL: llm.baseUrl,
              maxRetries: 0,
              defaultHeaders: { "x-api-key": client.apiKey },
            }),
          })
        : new AnthropicClient(client);
      if (!effort)
        return await complete(anthropic.completionModel({ modelId: llm.model }), { maxTokens: ANTHROPIC_MAX_TOKENS });
      // output_config.effort alone does not turn thinking on: without `thinking` the model answers straight away.
      try {
        return await complete(
          anthropic.completionModel({ modelId: llm.model, controls: effortControls(ANTHROPIC_EFFORTS) }),
          {
            maxTokens: ANTHROPIC_MAX_TOKENS_THINKING,
            reasoningEffort: effort,
            providerOptions: { thinking: { type: "adaptive" } },
          },
        );
      } catch (error) {
        if (!(error instanceof Error) || !OLD_THINKING_MODEL.test(error.message)) throw error;
        return await complete(anthropic.completionModel({ modelId: llm.model }), {
          maxTokens: ANTHROPIC_MAX_TOKENS_THINKING,
          providerOptions: { thinking: { type: "enabled", budget_tokens: ANTHROPIC_THINKING_BUDGET[effort] } },
        });
      }
    }
    const model = new OpenAIClient(client).completionModel({
      modelId: llm.model,
      api: "chat",
      ...(effort ? { controls: effortControls(OPENAI_EFFORTS) } : {}),
    });
    return await complete(model, { reasoningEffort: effort === "max" ? "high" : effort });
  } catch (error) {
    if (error instanceof LlmTruncatedError) throw error;
    if (signal?.aborted) throw error;
    if (request.abortSignal.aborted)
      throw new Error(`LLM request timed out after ${timeoutMs / 1000}s`, { cause: error });
    const message = error instanceof Error ? error.message : String(error);
    // An error body can echo the request; the key must never reach the UI or project warnings.
    throw new Error(
      `LLM request failed: ${(llm.apiKey.length >= 4 ? message.replaceAll(llm.apiKey, "***") : message).slice(0, BODY_EXCERPT)}`,
      { cause: error },
    );
  }
}

const TEST_TIMEOUT_MS = 60_000;

/** One tiny real request through the configured transport, for the Settings "Test" button. Never throws. */
export async function testLlm(): Promise<{ ok: boolean; ms: number; error?: string }> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const llm = getLlm();
  if (llm.mode === "off") return { ok: false, ms: 0, error: "Highlight AI is off. Choose an option and save first." };
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  try {
    const answer = await askJson(
      llm,
      [
        { role: "system", content: "You are a connectivity check. Answer with JSON only." },
        { role: "user", content: 'Reply with exactly this JSON and nothing else: {"ok":true}' },
      ],
      signal,
    );
    if (typeof answer === "object" && answer !== null && "ok" in answer && answer.ok === true)
      return { ok: true, ms: elapsed() };
    return {
      ok: false,
      ms: elapsed(),
      error: `The AI answered, but not with the expected JSON: ${JSON.stringify(answer).slice(0, BODY_EXCERPT)}`,
    };
  } catch (error) {
    if (signal.aborted) return { ok: false, ms: elapsed(), error: `No answer after ${TEST_TIMEOUT_MS / 1000}s` };
    return { ok: false, ms: elapsed(), error: error instanceof Error ? error.message : String(error) };
  }
}
