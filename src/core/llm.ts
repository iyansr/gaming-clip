import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicClient } from "@anvia/anthropic";
import {
  defineCompletionModelControls,
  generateCompletion,
  type JsonObject,
  type UserContentPart,
} from "@anvia/core/completion";
import { OpenAIClient } from "@anvia/openai";

import { AI_COMMAND_PRESETS, type LlmConfig, type LlmTask, getLlm } from "./settings";

/** A piece of a message: text, or a JPEG/PNG image given by absolute path. */
export type ChatPart = { type: "text"; text: string } | { type: "image"; path: string };

export interface ChatMessage {
  role: "system" | "user";
  content: string | ChatPart[];
}

/** The configured transport cannot take images (a custom LLM_COMMAND, or a model that refuses them): ask again text-only. */
export class LlmImagesUnsupportedError extends Error {
  override name = "LlmImagesUnsupportedError";
}

const IMAGE_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

function imageType(path: string): string {
  const type = IMAGE_TYPES[extname(path).toLowerCase()];
  if (!type) throw new Error(`Unsupported image file (use JPEG or PNG): ${path}`);
  return type;
}

/** Image paths of all messages, in message and part order. */
const imagePaths = (messages: ChatMessage[]): string[] =>
  messages.flatMap((message) =>
    typeof message.content === "string"
      ? []
      : message.content.flatMap((part) => (part.type === "image" ? [part.path] : [])),
  );

/** The text of a message; an image-free message of parts joins its texts. */
const plainText = (content: ChatMessage["content"]): string =>
  typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");

/**
 * Preset apps whose command can be given image files. The match is on the exact preset command (what the settings
 * presets produce); a custom LLM_COMMAND is opaque, so it never gets image flags.
 */
function imageCommandKind(command: string): "claude" | "codex" | null {
  for (const kind of ["claude", "codex"] as const) {
    const base = AI_COMMAND_PRESETS[kind].command;
    if (command === base || command.startsWith(`${base} `)) return kind;
  }
  return null;
}

/**
 * Whether the transport of `task` can take images: the API modes always (a model that refuses them is detected on the
 * call), a command only for the Claude Code and Codex presets.
 */
export function llmSupportsImages(task?: LlmTask): boolean {
  const llm = getLlm(task);
  if (llm.mode === "off") return false;
  return llm.mode === "command" ? imageCommandKind(llm.command) !== null : true;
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
 * Run `command` in `cwd`: `stdin` goes to the command's stdin, its stdout is the answer.
 * Runs in the temp dir so a coding-agent CLI does not load this repository's instructions.
 */
async function runCommand(command: string, cwd: string, stdin: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(COMMAND_TIMEOUT_MS);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  // POSIX: own process group, since a compound command (`a | b`, `cd x && cli`) leaves grandchildren
  // holding the stdout pipe, so stopping must kill the whole group, not just `sh`.
  // Windows: cmd.exe gets the command verbatim (`/s` strips the outer quotes) and `taskkill /T` kills the tree.
  const windows = process.platform === "win32";
  const proc = Bun.spawn(windows ? ["cmd.exe", "/d", "/s", "/c", `"${command}"`] : ["sh", "-c", command], {
    cwd,
    stdin: new Blob([stdin]),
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
 * Ask through the AI app command. Text-only messages run exactly as before. With images the files are copied into a
 * fresh temp dir that becomes the command's working directory, and only the two preset apps are supported:
 * - Claude Code gets `--tools Read --permission-mode dontAsk`: Read is its only tool, and dontAsk denies whatever is not
 *   pre-approved, so only the working directory (the frame copies) is readable. Measured against claude 2.1.322: with
 *   the default permission mode a user's own allow rules let it read a file outside the directory, with dontAsk it was
 *   denied. Bash, Edit and the network tools stay off, as in the text-only preset.
 * - Codex gets `-i <file>` per image after the `-` prompt (the flag takes several values, so it must come last).
 */
async function askCommand(llm: LlmConfig, messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  const paths = imagePaths(messages);
  if (paths.length === 0)
    return runCommand(
      llm.command,
      tmpdir(),
      messages.map((message) => plainText(message.content)).join("\n\n"),
      signal,
    );
  const kind = imageCommandKind(llm.command);
  if (!kind) throw new LlmImagesUnsupportedError("This AI command cannot take images");
  for (const path of paths) imageType(path);
  const dir = await mkdtemp(join(tmpdir(), "gclip-frames-"));
  try {
    const names = await Promise.all(
      paths.map(async (path, index) => {
        const name = `frame-${index + 1}${extname(path).toLowerCase()}`;
        await Bun.write(join(dir, name), Bun.file(path));
        return name;
      }),
    );
    let next = 0;
    const body = messages
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content
              .map((part) => {
                if (part.type === "text") return part.text;
                const name = names[next++]!;
                return kind === "claude" ? `[image ${next}: ${name}]` : `[image ${next}]`;
              })
              .join("\n"),
      )
      .join("\n\n");
    const base = AI_COMMAND_PRESETS[kind].command;
    const rest = llm.command.slice(base.length);
    const prompt =
      kind === "claude"
        ? `The image files named below are in the current directory. Open each one with the Read tool before you answer.\n\n${body}`
        : body;
    const command =
      kind === "claude"
        ? `claude -p --tools Read --permission-mode dontAsk${rest}`
        : `${base} ${names.map((name) => `-i ${name}`).join(" ")}${rest}`;
    return await runCommand(command, dir, prompt, signal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

/** What an API answers when its model has no vision (seen: "does not support image input", "image content is not supported"). */
const IMAGES_REFUSED =
  /(not support|unsupported|cannot|does not accept).{0,40}(image|vision|multimodal)|(image|vision|multimodal).{0,40}(not support|unsupported|not allowed|not accepted)/i;

/** The user messages as one multimodal message: texts as given, images read and sent as base64. */
async function userParts(messages: ChatMessage[]): Promise<UserContentPart[]> {
  const parts: UserContentPart[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      if (typeof message.content !== "string" && message.content.some((part) => part.type === "image"))
        throw new Error("A system message cannot carry images");
      continue;
    }
    for (const part of typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content) {
      if (part.type === "text") {
        parts.push({ type: "text", text: part.text });
        continue;
      }
      const mediaType = imageType(part.path);
      const data = Buffer.from(await Bun.file(part.path).arrayBuffer()).toString("base64");
      parts.push({ type: "image", image: { type: "data", data }, mediaType });
    }
  }
  return parts;
}

/** Ask through Anvia: an OpenAI-compatible (Chat Completions) or Anthropic-compatible (Messages) API. */
async function askEndpoint(llm: LlmConfig, messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  if ((llm.mode !== "openai" && llm.mode !== "anthropic") || !llm.model)
    throw new Error("The highlight AI is not set up: open Settings and choose a model");
  const effort = llm.effort === "auto" ? undefined : llm.effort;
  // Thinking takes far longer than a plain answer, so it gets the same budget as a headless coding-agent CLI.
  const timeoutMs = effort ? COMMAND_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  // The SDKs refuse an empty key; local servers (Ollama, LM Studio) ignore whatever is sent.
  const client = { apiKey: llm.apiKey || "none", ...(llm.baseUrl ? { baseUrl: llm.baseUrl } : {}) };
  const images = imagePaths(messages);
  const request = {
    instructions: messages
      .filter((message) => message.role === "system")
      .map((message) => plainText(message.content))
      .join("\n\n"),
    ...(images.length > 0
      ? { messages: [{ role: "user" as const, content: await userParts(messages) }] }
      : {
          prompt: messages
            .filter((message) => message.role === "user")
            .map((message) => plainText(message.content))
            .join("\n\n"),
        }),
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
    if (images.length > 0 && IMAGES_REFUSED.test(message)) {
      const safe = llm.apiKey.length >= 4 ? message.replaceAll(llm.apiKey, "***") : message;
      throw new LlmImagesUnsupportedError(`The model does not take images: ${safe.slice(0, BODY_EXCERPT)}`, {
        cause: error,
      });
    }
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
