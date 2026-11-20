import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Drives a real server process, like tests/settings.test.ts: the Advanced gates, the account store and the routes
 * are decided at startup, and other test files share this process's module cache.
 */

const SERVER = resolve(import.meta.dir, "../src/server/index.ts");
const ENV_KEYS = [
  "LLM_COMMAND",
  "LLM_PROVIDER",
  "LLM_BASE_URL",
  "LLM_API_KEY",
  "LLM_MODEL",
  "WHISPER_MODEL",
  "GCLIP_RENDER_JOBS",
  "ELEVENLABS_API_KEY",
  "GCLIP_ELEVENLABS_URL",
];
const SECRET = "yt-client-secret-0123456789";
const CLIENT_ID = "1234.apps.googleusercontent.com";

interface Running {
  base: string;
  port: number;
  stop: () => Promise<void>;
}

let root: string;
let workspace: string;
let models: string;
const running: Running[] = [];

/** Empty strings (not unset) so a developer's .env cannot leak into the child: Bun's .env never overrides defined variables. */
async function start(): Promise<Running> {
  const proc = Bun.spawn(["bun", SERVER], {
    cwd: resolve(import.meta.dir, ".."),
    env: {
      ...Bun.env,
      ...Object.fromEntries(ENV_KEYS.map((key) => [key, ""])),
      GCLIP_WORKSPACE: workspace,
      GCLIP_MODELS: models,
      PORT: "0",
      HOST: "127.0.0.1",
    },
    stdout: "pipe",
    stderr: "ignore",
  });
  const decoder = new TextDecoder();
  const reader = proc.stdout.getReader();
  let output = "";
  while (!/gaming-clip UI: \S+:\d+/.test(output)) {
    const { done, value } = await reader.read();
    if (done) throw new Error("server exited before it started listening");
    output += decoder.decode(value);
  }
  const port = Number(/gaming-clip UI: \S+:(\d+)/.exec(output)![1]);
  void (async () => {
    while (!(await reader.read()).done);
  })();
  const server: Running = {
    base: `http://127.0.0.1:${port}`,
    port,
    stop: async () => {
      proc.kill();
      await proc.exited;
    },
  };
  running.push(server);
  return server;
}

async function json(
  server: Running,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const res = await fetch(`${server.base}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // HTML pages (the OAuth callback) have no JSON body.
  }
  return { status: res.status, json: parsed, text };
}

/** Reads one platform's status without trusting a fabricated shape; missing entries read as empty. */
function accountEntry(body: Record<string, unknown> | null, platform: string): Record<string, unknown> {
  const accounts = body?.accounts;
  if (typeof accounts !== "object" || accounts === null || !(platform in accounts)) return {};
  const entry = (accounts as Record<string, unknown>)[platform];
  // Narrowed right after the lookup: every field read below is runtime-checked by the assertions.
  return typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
}

function stringField(body: Record<string, unknown> | null, key: string): string {
  const value = body?.[key];
  return typeof value === "string" ? value : "";
}

async function advancedOn(server: Running): Promise<void> {
  const saved = await json(server, "PATCH", "/api/settings", { advancedMode: true });
  expect(saved.status).toBe(200);
}

/** One second of 8 kHz mono 16-bit PCM, a real WAV the upload sniffer and ffprobe accept. */
function wav(): Uint8Array<ArrayBuffer> {
  const rate = 8000;
  const samples = rate;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), true);
  }
  return bytes;
}

/** A 1x1 PNG, enough for the sticker sniffer. */
const PNG: Uint8Array<ArrayBuffer> = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="),
  (character) => character.charCodeAt(0),
);

async function upload(
  server: Running,
  contentType: string,
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
  mood?: string,
): Promise<string> {
  const query = new URLSearchParams({ name });
  if (mood !== undefined) query.set("mood", mood);
  const res = await fetch(`${server.base}/api/library?${query}`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: bytes,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { file: string }).file;
}

/** The helper types a JSON body as an object; a project list is really an array. */
function firstProjectId(body: Record<string, unknown> | null): string {
  const list: unknown = body;
  if (!Array.isArray(list) || typeof list[0] !== "object" || list[0] === null) return "";
  const id = (list[0] as { id?: unknown }).id;
  return typeof id === "string" ? id : "";
}

function firstClip(body: Record<string, unknown> | null): Record<string, unknown> {
  const clips = body?.clips;
  if (!Array.isArray(clips) || typeof clips[0] !== "object" || clips[0] === null) return {};
  // Narrowed by the checks above; the rest of the test reads fields with runtime assertions.
  return clips[0] as Record<string, unknown>;
}

async function waitUntilIdle(projectId: string): Promise<void> {
  // Integration test against a child server process: fake timers cannot reach it, so poll the condition itself.
  for (let attempt = 0; attempt < 200; attempt++) {
    if (!(await Bun.file(join(workspace, "projects", projectId, ".busy")).exists())) return;
    await Bun.sleep(50);
  }
  throw new Error(`Project ${projectId} is still busy`);
}

/** Edits project.json directly, the only way a test can put a job marker there without running that job. */
async function mutateProject(projectId: string, mutate: (project: Record<string, unknown>) => void): Promise<void> {
  const file = join(workspace, "projects", projectId, "project.json");
  const project = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  mutate(project);
  await writeFile(file, JSON.stringify(project, null, 2));
}

async function projectWithClip(server: Running): Promise<{ projectId: string; clipId: string }> {
  const created = await json(server, "POST", "/api/projects", { inputs: ["/nonexistent/clip.mp4"] });
  expect(created.status).toBe(201);
  const projectId = firstProjectId(created.json);
  expect(projectId).not.toBe("");
  // The failed download job must let go of the project before the file is edited by hand. A source makes addClip
  // possible without downloading anything.
  await waitUntilIdle(projectId);
  await mutateProject(projectId, (project) => {
    project.source = {
      input: "/nonexistent/clip.mp4",
      videoId: null,
      title: "Conflict fixture",
      channel: "Test",
      duration: 600,
      width: 1280,
      height: 720,
      fps: 30,
    };
    const stages = project.stages;
    if (stages && typeof stages === "object")
      (stages as Record<string, unknown>).download = { status: "done", progress: 1 };
  });
  const added = await json(server, "POST", `/api/projects/${projectId}/clips`, { start: 1, end: 5, title: "conflict" });
  expect(added.status).toBe(200);
  const clipId = firstClip(added.json).id;
  expect(typeof clipId).toBe("string");
  return { projectId, clipId: clipId as string };
}

/** A silent WAV of at least `bytes` bytes: 44.1 kHz stereo, so 20 MB is a little over two minutes. */
function longWav(bytes: number): Uint8Array<ArrayBuffer> {
  const rate = 44_100;
  const channels = 2;
  const frames = Math.ceil((bytes - 44) / (channels * 2));
  const dataBytes = frames * channels * 2;
  const wavBytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(wavBytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) wavBytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  return wavBytes;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "gclip-server-advanced-"));
  workspace = join(root, "ws");
  models = join(root, "models");
  await mkdir(models, { recursive: true });
  await writeFile(join(models, "ggml-tiny.bin"), "fake model");
});

afterAll(async () => {
  await Promise.all(running.map((server) => server.stop()));
  await rm(root, { recursive: true, force: true });
});

describe("Advanced off", () => {
  test("plan, review, post, rules, accounts and moods refuse with the way to turn them on", async () => {
    const server = await start();

    const plan = await json(server, "POST", "/api/projects/nope/clips/clip1/plan", {});
    expect(plan.status).toBe(400);
    expect(plan.json?.error).toContain("story plan is off");

    const review = await json(server, "POST", "/api/projects/nope/clips/clip1/review", {});
    expect(review.status).toBe(400);
    expect(review.json?.error).toContain("Advanced mode");

    const post = await json(server, "POST", "/api/projects/nope/clips/clip1/post", { platform: "youtube" });
    expect(post.status).toBe(400);
    expect(post.json?.error).toContain("Advanced mode");

    const rule = await json(server, "POST", "/api/rules", { complaint: "the flashes hurt my eyes" });
    expect(rule.status).toBe(400);
    expect(rule.json?.error).toContain("Rules need Advanced mode");
    expect(await Bun.file(join(workspace, "rules.json")).exists()).toBe(false);

    const accounts = await json(server, "GET", "/api/accounts");
    expect(accounts.status).toBe(400);
    expect(accounts.json?.error).toContain("Advanced mode");

    const mood = await json(server, "PATCH", "/api/library/nope.wav", { mood: "epic" });
    expect(mood.status).toBe(400);
    expect(mood.json?.error).toContain("Advanced mode");

    // The new routes use the same request guards as the old ones.
    for (const [method, path, body] of [
      ["POST", "/api/rules", { complaint: "x" }],
      ["POST", "/api/projects/nope/clips/clip1/review", {}],
      ["GET", "/api/accounts", undefined],
    ] as const) {
      const hostile = await fetch(`${server.base}${path}`, {
        method,
        headers: { Host: "evil.example", "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect([method, path, hostile.status]).toEqual([method, path, 403]);
      const foreign = await fetch(`${server.base}${path}`, {
        method,
        headers: { Origin: "http://evil.example", "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect([method, path, foreign.status]).toEqual([method, path, 403]);
    }
    const plain = await fetch(`${server.base}/api/rules`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(plain.status).toBe(415);

    // Speaker models: a plain status read, no download in a test.
    const speakers = await json(server, "GET", "/api/settings/speaker-models");
    expect(speakers.status).toBe(200);
    expect(speakers.json).toMatchObject({ installed: false, downloading: null });

    await server.stop();
  }, 90_000);
});

describe("clip job conflicts", () => {
  test("render, edit and delete wait for a review or upload; review waits for a render", async () => {
    const server = await start();
    await advancedOn(server);
    const { projectId, clipId } = await projectWithClip(server);
    const clipPath = `/api/projects/${projectId}/clips/${clipId}`;

    // A review is running: a new render would delete the file it reads, and editing would rewrite its clip.
    await mutateProject(projectId, (project) => {
      Object.assign(firstClip(project), { reviewJob: { status: "running", round: 1 } });
    });
    const renderBlocked = await json(server, "POST", `/api/projects/${projectId}/render`, { clipIds: [clipId] });
    expect(renderBlocked.status).toBe(409);
    expect(String(renderBlocked.json?.error)).toContain("review");

    const patchBlocked = await json(server, "PATCH", clipPath, { title: "blocked" });
    expect(patchBlocked.status).toBe(409);
    expect(String(patchBlocked.json?.error)).toContain("review");
    expect((await json(server, "DELETE", clipPath)).status).toBe(409);
    expect(firstClip((await json(server, "GET", `/api/projects/${projectId}`)).json).title).toBe("conflict");

    // An upload is reading the file.
    await mutateProject(projectId, (project) => {
      const clip = firstClip(project);
      delete clip.reviewJob;
      clip.posts = [
        {
          platform: "youtube",
          status: "uploading",
          postedAt: new Date().toISOString(),
          renderedAt: "2026-01-01T00:00:00.000Z",
        },
      ];
    });
    const renderDuringUpload = await json(server, "POST", `/api/projects/${projectId}/render`, { clipIds: [clipId] });
    expect(renderDuringUpload.status).toBe(409);
    expect(String(renderDuringUpload.json?.error)).toContain("upload");
    expect((await json(server, "PATCH", clipPath, { title: "blocked" })).status).toBe(409);
    expect((await json(server, "DELETE", clipPath)).status).toBe(409);

    // A queued render owns the clip: the review must not plan over it.
    await mutateProject(projectId, (project) => {
      const clip = firstClip(project);
      delete clip.posts;
      clip.render = { status: "queued", progress: 0 };
    });
    const configured = await json(server, "PATCH", "/api/settings", {
      advancedMode: true,
      advReview: true,
      aiMode: "command",
      llmCommandPreset: "claude",
    });
    expect(configured.status).toBe(200);
    const reviewBlocked = await json(server, "POST", `${clipPath}/review`, {});
    expect(reviewBlocked.status).toBe(409);
    expect(String(reviewBlocked.json?.error)).toContain("rendering");

    // With the marker gone the edit goes through again.
    await mutateProject(projectId, (project) => {
      Object.assign(firstClip(project), { render: { status: "idle", progress: 0 } });
    });
    const allowed = await json(server, "PATCH", clipPath, { title: "allowed" });
    expect(allowed.status).toBe(200);
    expect((await json(server, "DELETE", `/api/projects/${projectId}`)).status).toBe(204);
    await server.stop();
  }, 120_000);
});

describe("accounts", () => {
  test("never leak a secret; config, connect URL, callback page and disconnect", async () => {
    const server = await start();
    await advancedOn(server);

    const initial = await json(server, "GET", "/api/accounts");
    expect(initial.status).toBe(200);
    expect(accountEntry(initial.json, "youtube")).toMatchObject({ connected: false, configured: false });
    expect(accountEntry(initial.json, "tiktok")).toMatchObject({ connected: false, configured: false });
    const redirectYoutube = `http://127.0.0.1:${server.port}/api/accounts/youtube/callback`;
    const redirectUris = initial.json?.redirectUris as Record<string, unknown>;
    expect(redirectUris.youtube).toBe(redirectYoutube);
    expect(redirectUris.tiktok).toBe(`http://127.0.0.1:${server.port}/api/accounts/tiktok/callback`);

    const saved = await json(server, "PUT", "/api/accounts/youtube/config", {
      clientId: CLIENT_ID,
      clientSecret: SECRET,
    });
    expect(saved.status).toBe(200);
    expect(accountEntry(saved.json, "youtube").configured).toBe(true);
    for (const text of [saved.text, JSON.stringify(await json(server, "GET", "/api/accounts"))]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(CLIENT_ID);
      expect(text).not.toContain("clientSecret");
      expect(text).not.toContain("accessToken");
      expect(text).not.toContain("refreshToken");
    }

    const file = join(workspace, "accounts.json");
    expect(await readFile(file, "utf8")).toContain(SECRET);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    // Half a client cannot be saved.
    const half = await json(server, "PUT", "/api/accounts/instagram/config", { clientId: "app-id" });
    expect(half.status).toBe(400);
    expect(half.json?.error).toContain("client secret");

    const connect = await json(server, "POST", "/api/accounts/youtube/connect", {});
    expect(connect.status).toBe(200);
    const url = stringField(connect.json, "url");
    expect(url).toContain("accounts.google.com");
    expect(url).toContain(encodeURIComponent(redirectYoutube));

    const noClient = await json(server, "POST", "/api/accounts/instagram/connect", {});
    expect(noClient.status).toBe(400);

    // A callback with an unknown state answers a page, not JSON or a stack trace.
    const callback = await fetch(`${server.base}/api/accounts/youtube/callback?state=bogus&code=x`);
    expect(callback.status).toBe(400);
    expect(callback.headers.get("content-type")).toContain("text/html");
    const page = await callback.text();
    expect(page).toContain("Connection failed");
    expect(page).not.toContain(SECRET);

    // An empty client id and secret remove the saved config.
    const cleared = await json(server, "PUT", "/api/accounts/youtube/config", { clientId: "", clientSecret: "" });
    expect(cleared.status).toBe(200);
    expect(accountEntry(cleared.json, "youtube").configured).toBe(false);
    expect(JSON.stringify(cleared.json)).not.toContain(SECRET);

    const disconnect = await json(server, "DELETE", "/api/accounts/youtube");
    expect(disconnect.status).toBe(200);

    const plain = await fetch(`${server.base}/api/accounts/youtube/config`, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(plain.status).toBe(415);
    await server.stop();
  }, 90_000);
});

describe("library mood", () => {
  test("sets, clears and validates the music mood of a sound", async () => {
    const server = await start();
    await advancedOn(server);

    const sound = await upload(server, "audio/wav", "chase bed", wav(), "sad");
    const library = JSON.stringify((await json(server, "GET", "/api/library")).json);
    expect(library).toContain(`"file":"${sound}"`);
    expect(library).toContain('"mood":"sad"');

    const badUpload = await fetch(`${server.base}/api/library?name=junk&mood=dramatic`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: wav(),
    });
    expect(badUpload.status).toBe(400);

    const set = await json(server, "PATCH", `/api/library/${sound}`, { mood: "epic" });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ file: sound, mood: "epic" });

    const invalid = await json(server, "PATCH", `/api/library/${sound}`, { mood: "dramatic" });
    expect(invalid.status).toBe(400);
    expect(invalid.json?.error).toContain("mood must be one of");

    const empty = await json(server, "PATCH", `/api/library/${sound}`, {});
    expect(empty.status).toBe(400);

    const both = await json(server, "PATCH", `/api/library/${sound}`, { name: "tension bed", mood: "chase" });
    expect(both.status).toBe(200);
    expect(both.json).toMatchObject({ file: sound, name: "tension bed", mood: "chase" });

    const cleared = await json(server, "PATCH", `/api/library/${sound}`, { mood: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json).not.toHaveProperty("mood");

    const sticker = await upload(server, "image/png", "face", PNG);
    const wrongKind = await json(server, "PATCH", `/api/library/${sticker}`, { mood: "epic" });
    expect(wrongKind.status).toBe(400);
    expect(wrongKind.json?.error).toContain("Only a sound");

    // The name-only patch still works.
    const renamed = await json(server, "PATCH", `/api/library/${sound}`, { name: "chase" });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toMatchObject({ name: "chase" });
    await server.stop();
  }, 90_000);

  test("a mood raises the upload cap from the sound limit to the music limit", async () => {
    const server = await start();
    await advancedOn(server);

    // 21 MB is over the 20 MB sound cap but under the 40 MB music cap, and about two minutes long.
    const big = longWav(21 * 1024 * 1024);
    const refused = await fetch(`${server.base}/api/library?name=big.wav`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: big,
    });
    expect(refused.status).toBe(413);

    const file = await upload(server, "audio/wav", "big bed", big, "epic");
    const library = JSON.stringify((await json(server, "GET", "/api/library")).json);
    expect(library).toContain(`"file":"${file}"`);
    expect(library).toContain('"mood":"epic"');
    await server.stop();
  }, 120_000);
});

describe("rules", () => {
  test("matches a check without an AI (keyword fallback) and saves anything else as a note", async () => {
    const server = await start();
    await advancedOn(server);

    // The AI mode is off, so addRule falls back to keyword matching; that path never calls a vendor.
    const check = await json(server, "POST", "/api/rules", { complaint: "the flashes hurt my eyes" });
    expect(check.status).toBe(200);
    expect(check.json).toMatchObject({ kind: "check", check: "flash" });
    const change = check.json?.change;
    expect(change === "enabled" || change === "tightened").toBe(true);
    expect(typeof check.json?.detail).toBe("string");

    const note = await json(server, "POST", "/api/rules", {
      complaint: "please keep the funny reaction a little longer",
    });
    expect(note.status).toBe(200);
    expect(note.json?.kind).toBe("note");
    expect(stringField(note.json, "line")).toContain("funny reaction");

    const empty = await json(server, "POST", "/api/rules", { complaint: "   " });
    expect(empty.status).toBe(400);
    const missing = await json(server, "POST", "/api/rules", {});
    expect(missing.status).toBe(400);

    const saved = JSON.parse(await readFile(join(workspace, "rules.json"), "utf8")) as Record<string, unknown>;
    // captionSync starts disabled by the registry; the matched flash check stays on.
    expect(saved.disabled).not.toContain("flash");
    expect(saved.thresholds).toBeInstanceOf(Object);
    expect(Object.keys(saved.thresholds as Record<string, number>).length).toBeGreaterThan(0);

    // With the switch on but the story plan off and no AI, planning still refuses with a clear message.
    const plan = await json(server, "POST", "/api/projects/nope/clips/clip1/plan", {});
    expect(plan.status).toBe(400);
    expect(plan.json?.error).toContain("story plan is off");
    await server.stop();
  }, 90_000);
});
