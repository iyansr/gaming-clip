import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { chatJson } from "../src/core/llm";
import { getLlm, settingsPath, updateSettings } from "../src/core/settings";

/** In-process: tests/setup.ts points GCLIP_WORKSPACE at a temp directory, so settings.json here is the test's own. */
afterEach(async () => {
  delete Bun.env.LLM_COMMAND;
  await rm(settingsPath(), { force: true });
});

// On Windows the model goes unquoted (cmd.exe has no single quotes); the model-name pattern keeps it inert there.
const quote = (model: string) => (process.platform === "win32" ? model : `'${model}'`);

describe("getLlm per task", () => {
  test("claude preset: the highlight task gets its model and effort, other tasks only their own model", async () => {
    await updateSettings({
      aiMode: "command",
      llmCommandPreset: "claude",
      highlightModel: "claude-opus-5",
      highlightEffort: "max",
      socialModel: "claude-haiku-4-5",
    });
    const base = 'claude -p --tools ""';
    expect(getLlm("highlights").command).toBe(`${base} --model ${quote("claude-opus-5")} --effort max`);
    expect(getLlm("highlights").effort).toBe("max");
    expect(getLlm("social").command).toBe(`${base} --model ${quote("claude-haiku-4-5")}`);
    expect(getLlm("social").effort).toBe("auto");
    // No override: the preset runs with its own default model.
    expect(getLlm("autoedit").command).toBe(base);
    expect(getLlm().command).toBe(base);
  });

  test("codex preset: -m for the model, -c model_reasoning_effort for the level, max maps to xhigh", async () => {
    await updateSettings({
      aiMode: "command",
      llmCommandPreset: "codex",
      highlightModel: "gpt-5.1",
      highlightEffort: "max",
    });
    const base = "codex exec --skip-git-repo-check --sandbox read-only --ephemeral -";
    expect(getLlm("highlights").command).toBe(`${base} -m ${quote("gpt-5.1")} -c model_reasoning_effort=xhigh`);
    await updateSettings({ highlightEffort: "medium" });
    expect(getLlm("highlights").command).toBe(`${base} -m ${quote("gpt-5.1")} -c model_reasoning_effort=medium`);
  });

  test("a custom LLM_COMMAND is opaque: overrides and effort never reach it", async () => {
    await updateSettings({
      aiMode: "command",
      llmCommandPreset: "claude",
      highlightModel: "x",
      highlightEffort: "high",
    });
    Bun.env.LLM_COMMAND = "my-ai --flag";
    expect(getLlm("highlights").command).toBe("my-ai --flag");
  });

  test("API modes: the override replaces the default model, an empty override keeps it", async () => {
    await updateSettings({
      aiMode: "openai",
      llmModel: "default-model",
      autoeditModel: "edit-model",
      highlightEffort: "low",
      autoeditEffort: "high",
    });
    expect(getLlm("autoedit").model).toBe("edit-model");
    expect(getLlm("highlights").model).toBe("default-model");
    expect(getLlm("social").model).toBe("default-model");
    expect(getLlm().model).toBe("default-model");
    // Each task with a thinking setting gets its own level; post text and the Test button have none.
    expect(getLlm("highlights").effort).toBe("low");
    expect(getLlm("autoedit").effort).toBe("high");
    expect(getLlm("social").effort).toBe("auto");
    expect(getLlm().effort).toBe("auto");
  });

  test("claude preset: the AI edit task gets its own effort flag", async () => {
    await updateSettings({ aiMode: "command", llmCommandPreset: "claude", autoeditEffort: "medium" });
    expect(getLlm("autoedit").command).toBe('claude -p --tools "" --effort medium');
    expect(getLlm("highlights").command).toBe('claude -p --tools ""');
  });
});

/** Answers every request with `answer` (default {"ok":true}) in the shape of the API under test and records the request bodies. */
function mockApi(kind: "openai" | "anthropic", answer = '{"ok":true}') {
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push((await req.json()) as Record<string, unknown>);
      if (kind === "openai") {
        return Response.json({
          id: "x",
          object: "chat.completion",
          created: 0,
          model: "m",
          choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      return Response.json({
        id: "x",
        type: "message",
        role: "assistant",
        model: "m",
        content: [{ type: "text", text: answer }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
  return { bodies, server };
}
describe("chatJson effort reaches the request", () => {
  const messages = [{ role: "user" as const, content: "hi" }];

  test("OpenAI-compatible: reasoning_effort for the highlight task only, max sent as high", async () => {
    const { bodies, server } = mockApi("openai");
    try {
      await updateSettings({
        aiMode: "openai",
        llmModel: "default-model",
        llmBaseUrl: `http://127.0.0.1:${server.port}/v1`,
        highlightModel: "think-model",
        highlightEffort: "max",
      });
      await chatJson("highlights", messages);
      await chatJson("social", messages);
      expect(bodies[0]).toMatchObject({ model: "think-model", reasoning_effort: "high" });
      expect(bodies[1]).toMatchObject({ model: "default-model" });
      expect(bodies[1]).not.toHaveProperty("reasoning_effort");
    } finally {
      await server.stop(true);
    }
  });

  test("Anthropic-compatible: output_config.effort and a larger token limit only when an effort is set", async () => {
    const { bodies, server } = mockApi("anthropic");
    try {
      await updateSettings({
        aiMode: "anthropic",
        llmModel: "some-claude",
        llmBaseUrl: `http://127.0.0.1:${server.port}`,
        highlightEffort: "max",
      });
      await chatJson("highlights", messages);
      await chatJson("autoedit", messages);
      expect(bodies[0]).toMatchObject({
        model: "some-claude",
        max_tokens: 16000,
        output_config: { effort: "max" },
        thinking: { type: "adaptive" },
      });
      expect(bodies[1]).toMatchObject({ model: "some-claude", max_tokens: 8192 });
      expect(bodies[1]).not.toHaveProperty("output_config");
      expect(bodies[1]).not.toHaveProperty("thinking");
    } finally {
      await server.stop(true);
    }
  });

  test("Anthropic-compatible: an older model that rejects adaptive thinking gets a manual thinking budget", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { thinking?: { type: string } };
        bodies.push(body);
        if (body.thinking?.type === "adaptive") {
          return Response.json(
            {
              type: "error",
              error: { type: "invalid_request_error", message: "adaptive thinking is not supported on this model" },
            },
            { status: 400 },
          );
        }
        return Response.json({
          id: "x",
          type: "message",
          role: "assistant",
          model: "m",
          content: [{ type: "text", text: '{"ok":true}' }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    try {
      await updateSettings({
        aiMode: "anthropic",
        llmModel: "old-claude",
        llmBaseUrl: `http://127.0.0.1:${server.port}`,
        autoeditEffort: "medium",
      });
      expect(await chatJson("autoedit", messages)).toEqual({ ok: true });
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toMatchObject({ max_tokens: 16000, thinking: { type: "enabled", budget_tokens: 4096 } });
      expect(bodies[1]).not.toHaveProperty("output_config");
    } finally {
      await server.stop(true);
    }
  });
});

describe("chatJson reads a self-corrected answer", () => {
  // Real Claude answers: invalid JSON first, then a corrected object on a new line.
  const answers = [
    '{"clips":[{"start":13:03.8,"end":13:33.9,"title":"A","score":62},{"start":132.0,"end":162.0,"title":"B","score":50}]}\nWait, I must give valid JSON only. Corrected:\n{"clips":[{"start":"02:13:03.8","end":"02:13:33.9","title":"A {fixed}","score":62}]}',
    '{"clips":[{"start":2*60+... \nInvalid format avoided below.\n{"clips":[{"start":"02:19:02.0","end":"02:19:27.9","title":"B","score":55}]}',
  ];
  for (const [index, answer] of answers.entries()) {
    test(`the corrected object wins without asking again (${index + 1})`, async () => {
      const { bodies, server } = mockApi("anthropic", answer);
      try {
        await updateSettings({ aiMode: "anthropic", llmModel: "m", llmBaseUrl: `http://127.0.0.1:${server.port}` });
        const result = (await chatJson("highlights", [{ role: "user", content: "hi" }])) as {
          clips: { start: string }[];
        };
        expect(result.clips).toHaveLength(1);
        expect(typeof result.clips[0]!.start).toBe("string");
        expect(bodies).toHaveLength(1);
      } finally {
        await server.stop(true);
      }
    });
  }
});
