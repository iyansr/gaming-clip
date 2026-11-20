import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chatJson, LlmImagesUnsupportedError, llmSupportsImages } from "../src/core/llm";
import { settingsPath, updateSettings } from "../src/core/settings";

const posix = process.platform !== "win32";
const root = join(import.meta.dir, "..");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

let work: string;
let jpegPath: string;
let pngPath: string;
let cases = 0;

// A stand-in for the claude and codex CLIs: records its arguments, directory, the files next to it and stdin.
const FAKE_CLI = `#!/bin/sh
{
  for a in "$@"; do printf 'ARG:%s\\n' "$a"; done
  printf 'PWD:%s\\n' "$(pwd -P)"
  for f in *; do [ -e "$f" ] && printf 'FILE:%s:%s\\n' "$f" "$(wc -c < "$f" | tr -d ' ')"; done
  printf 'STDIN:\\n'
  cat
} > "$FAKE_OUT"
echo '{"ok":true}'
`;

// Runs one chatJson call. A child process, because Bun.spawn hands its children the environment of process start, so
// the fake CLIs can only be put first on PATH from outside.
const RUNNER = `
import { chatJson, LlmImagesUnsupportedError, llmSupportsImages } from ${JSON.stringify(join(root, "src/core/llm"))};
import { updateSettings } from ${JSON.stringify(join(root, "src/core/settings"))};
const input = JSON.parse(process.env.CASE);
await updateSettings(input.settings);
// Set after saving: a command in the environment locks the AI mode setting.
if (process.env.CASE_COMMAND) Bun.env.LLM_COMMAND = process.env.CASE_COMMAND;
const supports = llmSupportsImages("social");
try {
  console.log(JSON.stringify({ supports, answer: await chatJson("social", input.messages) }));
} catch (error) {
  console.log(JSON.stringify({ supports, error: error instanceof LlmImagesUnsupportedError ? "unsupported" : String(error) }));
}
`;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "gclip-llm-images-"));
  await mkdir(join(work, "bin"));
  await mkdir(join(work, "tmp"));
  await writeFile(join(work, "runner.ts"), RUNNER);
  jpegPath = join(work, "a.jpg");
  pngPath = join(work, "b.png");
  await writeFile(jpegPath, JPEG);
  await writeFile(pngPath, PNG);
  for (const name of ["claude", "codex"]) {
    await writeFile(join(work, "bin", name), FAKE_CLI);
    await chmod(join(work, "bin", name), 0o755);
  }
});

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

afterEach(async () => {
  await rm(settingsPath(), { force: true });
});

type Messages = Parameters<typeof chatJson>[1];

/** chatJson in a child process whose PATH starts with the fake CLIs and whose temp dir is the test's own. */
async function runCase(settings: Record<string, unknown>, messages: Messages, env: Record<string, string> = {}) {
  const out = join(work, `out-${++cases}.txt`);
  const proc = Bun.spawn(["bun", join(work, "runner.ts")], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${join(work, "bin")}:${process.env.PATH}`,
      TMPDIR: join(work, "tmp"),
      GCLIP_WORKSPACE: join(work, `ws-${cases}`),
      LLM_COMMAND: "",
      FAKE_OUT: out,
      CASE: JSON.stringify({ settings, messages }),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  const result = JSON.parse(stdout.trim().split("\n").at(-1) || "null") as {
    supports: boolean;
    answer?: unknown;
    error?: string;
  } | null;
  if (!result) throw new Error(`runner printed no result: ${stderr}`);
  return { ...result, out };
}

/** What the fake CLI recorded on its run. */
async function recorded(out: string) {
  const lines = (await readFile(out, "utf8")).split("\n");
  const stdinAt = lines.indexOf("STDIN:");
  const pick = (prefix: string) =>
    lines.slice(0, stdinAt).flatMap((l) => (l.startsWith(prefix) ? [l.slice(prefix.length)] : []));
  return {
    args: pick("ARG:"),
    cwd: pick("PWD:")[0]!,
    files: pick("FILE:"),
    stdin: lines.slice(stdinAt + 1).join("\n"),
  };
}

const framesDirs = async () => (await readdir(join(work, "tmp"))).filter((name) => name.startsWith("gclip-frames-"));

describe.skipIf(!posix)("command mode", () => {
  const withImages = (): Messages => [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: [
        { type: "text", text: "before" },
        { type: "image", path: jpegPath },
        { type: "image", path: pngPath },
        { type: "text", text: "after" },
      ],
    },
  ];

  test("text-only messages run the unchanged preset command in the temp dir", async () => {
    const messages: Messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ];
    const result = await runCase({ aiMode: "command", llmCommandPreset: "claude", socialModel: "m1" }, messages);
    expect(result.answer).toEqual({ ok: true });
    const run = await recorded(result.out);
    expect(run.args).toEqual(["-p", "--tools", "", "--model", "m1"]);
    expect(run.stdin).toBe("sys\n\nhello");
    expect(run.files).toEqual([]);
    expect(await framesDirs()).toEqual([]);
    // The same text as a parts array is the same prompt.
    const parts: Messages = [messages[0]!, { role: "user", content: [{ type: "text", text: "hello" }] }];
    const again = await runCase({ aiMode: "command", llmCommandPreset: "claude", socialModel: "m1" }, parts);
    expect(await recorded(again.out)).toEqual({ ...run, cwd: (await recorded(again.out)).cwd });
  });

  test("claude preset: frames are copied next to the command, Read is the only tool, dontAsk keeps it there", async () => {
    const result = await runCase({ aiMode: "command", llmCommandPreset: "claude", socialModel: "m1" }, withImages());
    expect(result.supports).toBe(true);
    expect(result.answer).toEqual({ ok: true });
    const run = await recorded(result.out);
    expect(run.args).toEqual(["-p", "--tools", "Read", "--permission-mode", "dontAsk", "--model", "m1"]);
    expect(run.cwd).toContain("gclip-frames-");
    expect(run.files).toEqual(["frame-1.jpg:4", "frame-2.png:4"]);
    expect(run.stdin).toContain("Open each one with the Read tool");
    expect(run.stdin).toContain("sys\n\nbefore\n[image 1: frame-1.jpg]\n[image 2: frame-2.png]\nafter");
    // The temp dir is gone once the call returns.
    expect(existsSync(run.cwd)).toBe(false);
    expect(await framesDirs()).toEqual([]);
  });

  test("codex preset: one -i per frame after the - prompt, before the model flag", async () => {
    const result = await runCase({ aiMode: "command", llmCommandPreset: "codex", socialModel: "gpt-x" }, withImages());
    expect(result.supports).toBe(true);
    const run = await recorded(result.out);
    const dash = run.args.indexOf("-");
    expect(run.args.slice(dash)).toEqual(["-", "-i", "frame-1.jpg", "-i", "frame-2.png", "-m", "gpt-x"]);
    expect(run.args.slice(0, dash)).toEqual(["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral"]);
    expect(run.files).toEqual(["frame-1.jpg:4", "frame-2.png:4"]);
    expect(run.stdin).toContain("before\n[image 1]\n[image 2]\nafter");
    expect(await framesDirs()).toEqual([]);
  });

  test("a custom LLM_COMMAND cannot take images and is never run", async () => {
    const result = await runCase({ aiMode: "command", llmCommandPreset: "claude" }, withImages(), {
      CASE_COMMAND: "claude --my-flag",
    });
    expect(result.supports).toBe(false);
    expect(result.error).toBe("unsupported");
    expect(existsSync(result.out)).toBe(false);
    // Text-only still works through it.
    const plain = await runCase({ aiMode: "command", llmCommandPreset: "claude" }, [{ role: "user", content: "hi" }], {
      CASE_COMMAND: "claude --my-flag",
    });
    expect(plain.answer).toEqual({ ok: true });
    expect((await recorded(plain.out)).args).toEqual(["--my-flag"]);
  });

  test("a file that is not JPEG or PNG is refused before anything runs", async () => {
    const result = await runCase({ aiMode: "command", llmCommandPreset: "claude" }, [
      { role: "user", content: [{ type: "image", path: join(work, "x.gif") }] },
    ]);
    expect(result.error).toContain("JPEG or PNG");
    expect(existsSync(result.out)).toBe(false);
  });
});

/** Records request bodies; answers with `status` and the given body in the shape of the API under test. */
function mockApi(kind: "openai" | "anthropic", reply?: { status: number; body: unknown }) {
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push((await req.json()) as Record<string, unknown>);
      if (reply) return Response.json(reply.body, { status: reply.status });
      if (kind === "openai") {
        return Response.json({
          id: "x",
          object: "chat.completion",
          created: 0,
          model: "m",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: '{"ok":true}' },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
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
  return { bodies, server };
}

const imageMessages = () => [
  { role: "system" as const, content: "sys" },
  {
    role: "user" as const,
    content: [
      { type: "text" as const, text: "look" },
      { type: "image" as const, path: jpegPath },
      { type: "image" as const, path: pngPath },
    ],
  },
];

describe("API modes", () => {
  test("Anthropic: images go as base64 image blocks, in order, after the text", async () => {
    const { bodies, server } = mockApi("anthropic");
    try {
      await updateSettings({
        aiMode: "anthropic",
        llmModel: "m",
        llmBaseUrl: `http://127.0.0.1:${server.port}`,
      });
      expect(llmSupportsImages()).toBe(true);
      expect(await chatJson("social", imageMessages())).toEqual({ ok: true });
      const body = bodies[0]! as {
        system: unknown;
        messages: { role: string; content: unknown[] }[];
      };
      expect(JSON.stringify(body.system)).toContain("sys");
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0]!.role).toBe("user");
      expect(body.messages[0]!.content).toEqual([
        { type: "text", text: "look" },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/jpeg",
            data: JPEG.toString("base64"),
          },
        },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: PNG.toString("base64"),
          },
        },
      ]);
    } finally {
      await server.stop(true);
    }
  });

  test("OpenAI-compatible: images go as image_url data URLs", async () => {
    const { bodies, server } = mockApi("openai");
    try {
      await updateSettings({
        aiMode: "openai",
        llmModel: "m",
        llmBaseUrl: `http://127.0.0.1:${server.port}`,
      });
      expect(await chatJson("social", imageMessages())).toEqual({ ok: true });
      const body = bodies[0]! as {
        messages: { role: string; content: unknown }[];
      };
      expect(body.messages[0]).toEqual({ role: "system", content: "sys" });
      expect(body.messages[1]!.role).toBe("user");
      expect(body.messages[1]!.content).toEqual([
        { type: "text", text: "look" },
        {
          type: "image_url",
          image_url: {
            url: `data:image/jpeg;base64,${JPEG.toString("base64")}`,
          },
        },
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` },
        },
      ]);
    } finally {
      await server.stop(true);
    }
  });

  for (const kind of ["anthropic", "openai"] as const) {
    test(`${kind}: text-only requests are the same body for a string and for a text-parts message`, async () => {
      const { bodies, server } = mockApi(kind);
      try {
        await updateSettings({
          aiMode: kind,
          llmModel: "m",
          llmBaseUrl: `http://127.0.0.1:${server.port}`,
          socialModel: "m",
        });
        await chatJson("social", [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ]);
        await chatJson("social", [
          { role: "system", content: "sys" },
          { role: "user", content: [{ type: "text", text: "hi" }] },
        ]);
        expect(bodies).toHaveLength(2);
        expect(bodies[1]).toEqual(bodies[0]!);
        // Prompt as a plain string, not a parts array: the pre-images request shape.
        const messages = bodies[0]!.messages as {
          role: string;
          content: unknown;
        }[];
        expect(messages.at(-1)).toEqual({ role: "user", content: "hi" });
      } finally {
        await server.stop(true);
      }
    });
  }

  test("a model without vision becomes LlmImagesUnsupportedError, and the key is not echoed", async () => {
    const { server } = mockApi("openai", {
      status: 400,
      body: {
        error: {
          message: "This model does not support image input (key sk-secret-1234)",
          type: "invalid_request_error",
        },
      },
    });
    try {
      await updateSettings({
        aiMode: "openai",
        llmModel: "m",
        llmApiKey: "sk-secret-1234",
        llmBaseUrl: `http://127.0.0.1:${server.port}`,
      });
      const error = await chatJson("social", imageMessages()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(LlmImagesUnsupportedError);
      expect((error as Error).message).not.toContain("sk-secret-1234");
      // The same failure without images stays an ordinary error.
      const plain = await chatJson("social", [{ role: "user", content: "hi" }]).catch((e: unknown) => e);
      expect(plain).not.toBeInstanceOf(LlmImagesUnsupportedError);
    } finally {
      await server.stop(true);
    }
  });

  test("llmSupportsImages is false with the AI off", () => {
    expect(llmSupportsImages()).toBe(false);
  });
});
