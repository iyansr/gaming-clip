import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  accountCredentials,
  accountsPath,
  accountStatus,
  disconnect,
  finishConnect,
  GRAPH_VERSION,
  hosts,
  redirectUriFor,
  saveClientConfig,
  startConnect,
  tuning,
} from "../src/core/accounts";
import { projectPaths } from "../src/core/config";
import { postBlocker, postClip } from "../src/core/post";
import { chunkPlan } from "../src/core/post/tiktok";
import { youtubeSnippet } from "../src/core/post/youtube";
import { ConflictError, createProject, getProject, updateProject, ValidationError } from "../src/core/store";
import {
  DEFAULT_CLIP_SETTINGS,
  DEFAULT_THUMBNAIL,
  EMPTY_TIMELINE,
  type Clip,
  type PostPlatform,
} from "../src/shared/types";

// ---------------------------------------------------------------------------------------------
// One local server plays Google, Meta and TikTok. Their paths do not overlap.
// ---------------------------------------------------------------------------------------------

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  form?: URLSearchParams;
  json?: Record<string, unknown>;
  bytes?: number;
}

const mock = {
  seen: [] as Seen[],
  /** PKCE challenge of the authorization URL under test and how it is encoded. */
  challenge: "",
  encoding: "base64url" as "base64url" | "hex",
  googleExpiresIn: 3600,
  googleRefreshes: 0,
  googlePrivacy: "private",
  youtubePuts: 0,
  youtubeFailFirstPut: false,
  metaExpiresIn: 5_184_000,
  metaExchanges: 0,
  metaPages: [] as unknown[],
  igPolls: 0,
  igFailInit: false,
  tiktokExpiresIn: 7200,
  tiktokRefreshes: 0,
  tiktokPolls: 0,
  tiktokFailStatus: false,
  tiktokPuts: [] as string[],
  tiktokInitStatus: 200,
};

function resetMock() {
  mock.seen = [];
  mock.googleExpiresIn = 3600;
  mock.googleRefreshes = 0;
  mock.googlePrivacy = "private";
  mock.youtubePuts = 0;
  mock.youtubeFailFirstPut = false;
  mock.metaExpiresIn = 5_184_000;
  mock.metaExchanges = 0;
  mock.metaPages = [
    {
      id: "page-1",
      name: "Page",
      access_token: "page-token-1",
      instagram_business_account: { id: "ig-77", username: "streamer" },
    },
  ];
  mock.igPolls = 0;
  mock.igFailInit = false;
  mock.tiktokExpiresIn = 7200;
  mock.tiktokRefreshes = 0;
  mock.tiktokPolls = 0;
  mock.tiktokFailStatus = false;
  mock.tiktokPuts = [];
  mock.tiktokInitStatus = 200;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const verifierMatches = (verifier: string | null) =>
  verifier !== null && createHash("sha256").update(verifier).digest(mock.encoding) === mock.challenge;

async function handle(request: Request, base: string): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const type = request.headers.get("Content-Type") ?? "";
  const seen: Seen = { method: request.method, path, headers: request.headers };
  let raw: ArrayBuffer | null = null;
  if (request.method !== "GET") {
    raw = await request.arrayBuffer();
    if (type.startsWith("application/x-www-form-urlencoded"))
      seen.form = new URLSearchParams(new TextDecoder().decode(raw));
    else if (type.startsWith("application/json") && raw.byteLength > 0) {
      seen.json = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
    } else seen.bytes = raw.byteLength;
  }
  mock.seen.push(seen);
  const auth = request.headers.get("Authorization") ?? "";

  // ---- Google OAuth
  if (path === "/token") {
    const form = seen.form!;
    if (form.get("client_id") !== "cid" || form.get("client_secret") !== "csecret")
      return json({ error: "invalid_client" }, 401);
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") !== "good-code" || !verifierMatches(form.get("code_verifier"))) {
        return json({ error: "invalid_grant", error_description: "bad code or verifier" }, 400);
      }
      return json({
        access_token: "yt-access-0",
        refresh_token: "yt-refresh",
        expires_in: mock.googleExpiresIn,
        scope: "https://www.googleapis.com/auth/youtube.upload",
      });
    }
    if (form.get("refresh_token") !== "yt-refresh") {
      return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
    }
    mock.googleRefreshes += 1;
    return json({ access_token: `yt-access-${mock.googleRefreshes}`, expires_in: 3600 });
  }

  // ---- YouTube upload
  if (path === "/upload/youtube/v3/videos") {
    if (!auth.startsWith("Bearer yt-access-")) return json({ error: { message: "bad token" } }, 401);
    return new Response(null, { status: 200, headers: { Location: `${base}/yt-session/abc` } });
  }
  if (path === "/yt-session/abc") {
    const range = request.headers.get("Content-Range") ?? "";
    if (range.startsWith("bytes */")) return new Response(null, { status: 308, headers: { Range: "bytes=0-99" } });
    mock.youtubePuts += 1;
    if (mock.youtubeFailFirstPut && mock.youtubePuts === 1) return new Response("try later", { status: 503 });
    return json({ id: "vid123", status: { privacyStatus: mock.googlePrivacy, uploadStatus: "uploaded" } }, 201);
  }

  // ---- Meta
  if (path === `/${GRAPH_VERSION}/oauth/access_token`) {
    const query = url.searchParams;
    if (query.get("client_id") !== "cid" || query.get("client_secret") !== "csecret")
      return json({ error: { message: "bad app" } }, 400);
    if (query.get("grant_type") === "fb_exchange_token") {
      mock.metaExchanges += 1;
      return json({ access_token: `long-user-${mock.metaExchanges}`, expires_in: mock.metaExpiresIn });
    }
    if (query.get("code") !== "good-code") return json({ error: { message: "bad code" } }, 400);
    return json({ access_token: "short-user" });
  }
  if (path === `/${GRAPH_VERSION}/me/accounts`) {
    if (!auth.startsWith("Bearer long-user-")) return json({ error: { message: "bad user token" } }, 401);
    return json({ data: mock.metaPages });
  }
  if (path === `/${GRAPH_VERSION}/ig-77/media`) {
    if (auth !== "Bearer page-token-1") return json({ error: { message: "bad page token" } }, 401);
    if (mock.igFailInit) return json({ error: { message: "Page Publishing Authorization is required" } }, 400);
    return json({ id: "container-9", uri: `${base}/ig-api-upload/${GRAPH_VERSION}/container-9` });
  }
  if (path === `/ig-api-upload/${GRAPH_VERSION}/container-9`)
    return json({ success: true, message: "Upload successful." });
  if (path === `/${GRAPH_VERSION}/container-9`) {
    mock.igPolls += 1;
    return json({ status_code: mock.igPolls < 3 ? "IN_PROGRESS" : "FINISHED" });
  }
  if (path === `/${GRAPH_VERSION}/ig-77/media_publish`) return json({ id: "media-5" });
  if (path === `/${GRAPH_VERSION}/media-5`) return json({ permalink: "https://www.instagram.com/reel/XYZ/" });

  // ---- TikTok
  if (path === "/v2/oauth/token/") {
    const form = seen.form!;
    if (form.get("client_key") !== "cid" || form.get("client_secret") !== "csecret") {
      return json({ error: "invalid_client", error_description: "bad key" }, 401);
    }
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") !== "good-code" || !verifierMatches(form.get("code_verifier"))) {
        return json({ error: "invalid_grant", error_description: "bad code or verifier" }, 400);
      }
      return json({
        access_token: "tt-access-0",
        refresh_token: "tt-refresh-0",
        expires_in: mock.tiktokExpiresIn,
        refresh_expires_in: 15_552_000,
        open_id: "open-1",
        scope: "video.upload",
        token_type: "Bearer",
      });
    }
    // Rotation: only the latest refresh token works.
    if (form.get("refresh_token") !== `tt-refresh-${mock.tiktokRefreshes}`) {
      return json({ error: "invalid_grant", error_description: "refresh token replaced" }, 400);
    }
    mock.tiktokRefreshes += 1;
    return json({
      access_token: `tt-access-${mock.tiktokRefreshes}`,
      refresh_token: `tt-refresh-${mock.tiktokRefreshes}`,
      expires_in: 7200,
      refresh_expires_in: 15_552_000,
      open_id: "open-1",
      scope: "video.upload",
    });
  }
  if (path === "/v2/post/publish/inbox/video/init/") {
    if (!auth.startsWith("Bearer tt-access-"))
      return json({ error: { code: "access_token_invalid", message: "bad token" } }, 401);
    if (mock.tiktokInitStatus !== 200) {
      return json(
        { error: { code: "spam_risk_too_many_pending_share", message: "too many pending shares" } },
        mock.tiktokInitStatus,
      );
    }
    return json({
      data: { publish_id: "v_inbox_file~v2.1", upload_url: `${base}/tt-upload/?upload_id=1` },
      error: { code: "ok", message: "" },
    });
  }
  if (path === "/tt-upload/") {
    mock.tiktokPuts.push(`${request.headers.get("Content-Range")}|${raw?.byteLength}`);
    const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(request.headers.get("Content-Range") ?? "");
    const last = range && Number(range[2]) + 1 === Number(range[3]);
    return new Response(null, { status: last ? 201 : 206 });
  }
  if (path === "/v2/post/publish/status/fetch/") {
    mock.tiktokPolls += 1;
    if (mock.tiktokFailStatus)
      return json({ data: { status: "FAILED", fail_reason: "duration_check_failed" }, error: { code: "ok" } });
    const status = mock.tiktokPolls < 2 ? "PROCESSING_UPLOAD" : "SEND_TO_USER_INBOX";
    return json({ data: { status }, error: { code: "ok", message: "" } });
  }
  return new Response("not found", { status: 404 });
}

let server: Bun.Server<undefined>;
const savedHosts = { ...hosts };
const savedTuning = { ...tuning };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => handle(request, `http://127.0.0.1:${server.port}`),
  });
  const base = `http://127.0.0.1:${server.port}`;
  for (const key of Object.keys(hosts) as (keyof typeof hosts)[]) hosts[key] = base;
  tuning.retryDelayMs = 1;
  tuning.pollMs = 1;
  tuning.pollTimeoutMs = 2000;
});

afterAll(async () => {
  await server.stop(true);
  Object.assign(hosts, savedHosts);
  Object.assign(tuning, savedTuning);
});

beforeEach(async () => {
  resetMock();
  await rm(accountsPath(), { force: true });
});

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const redirect = (platform: PostPlatform) => redirectUriFor(platform, 4173);

/** Saves a client config and walks the whole OAuth round trip against the mock. */
async function connect(platform: PostPlatform): Promise<URL> {
  await saveClientConfig(platform, { clientId: "cid", clientSecret: "csecret" });
  const { url } = startConnect(platform, redirect(platform));
  const parsed = new URL(url);
  mock.challenge = parsed.searchParams.get("code_challenge") ?? "";
  mock.encoding = platform === "tiktok" ? "hex" : "base64url";
  await finishConnect(
    platform,
    new URLSearchParams({ code: "good-code", state: parsed.searchParams.get("state") ?? "" }),
    redirect(platform),
  );
  return parsed;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("Expected the promise to reject");
}

const calls = (path: string) => mock.seen.filter((entry) => entry.path === path);

const SIZE = 300_000;

/** A project with one clip whose render is done and whose review passed for that render. */
async function makeClip(
  mutate: (clip: Clip) => void = () => {},
  size = SIZE,
): Promise<{ projectId: string; clipId: string; file: string }> {
  const created = await createProject("https://example.com/watch?v=post");
  const clipId = "clip01";
  const renderedAt = "2026-01-01T00:00:00.000Z";
  const file = join(projectPaths(created.id).clipsDir, "clip01.mp4");
  await mkdir(projectPaths(created.id).clipsDir, { recursive: true });
  await writeFile(file, new Uint8Array(size).fill(7));
  await updateProject(created.id, (project) => {
    const clip: Clip = {
      id: clipId,
      start: 0,
      end: 30,
      title: "Insane clutch",
      reason: "",
      score: 90,
      source: "manual",
      selected: true,
      settings: structuredClone(DEFAULT_CLIP_SETTINGS),
      render: { status: "done", progress: 1, file: "clip01.mp4", renderedAt },
      thumbnail: structuredClone(DEFAULT_THUMBNAIL),
      social: {
        language: "en",
        instagram: { caption: "He hit the shot #gaming", hashtags: ["gaming"] },
        tiktok: { caption: "tt", hashtags: [] },
        youtube: {
          title: "The shot <nobody> saw",
          description: "A wild clutch.\n\n#Shorts #gaming",
          hashtags: ["Shorts", "gaming"],
        },
        generatedAt: renderedAt,
        start: 0,
        end: 30,
      },
      timeline: structuredClone(EMPTY_TIMELINE),
      review: { status: "passed", rounds: 1, modelCalls: 3, faults: [], reviewedAt: renderedAt, renderedAt },
    };
    mutate(clip);
    project.clips.push(clip);
  });
  return { projectId: created.id, clipId, file };
}

async function postsOf(projectId: string) {
  return (await getProject(projectId)).clips[0]!.posts ?? [];
}

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

describe("accounts storage", () => {
  test("keeps secrets in a 0600 file and out of accountStatus", async () => {
    expect(accountStatus()).toEqual({
      youtube: { connected: false, configured: false },
      instagram: { connected: false, configured: false },
      tiktok: { connected: false, configured: false },
    });
    await saveClientConfig("youtube", { clientId: "cid", clientSecret: "csecret" });
    await connect("youtube");
    if (process.platform !== "win32") expect((await stat(accountsPath())).mode & 0o777).toBe(0o600);

    const saved = await readFile(accountsPath(), "utf8");
    expect(saved).toContain("csecret");
    expect(saved).toContain("yt-refresh");

    const status = accountStatus();
    expect(status.youtube).toEqual({ connected: true, configured: true });
    const text = JSON.stringify(status);
    for (const secret of ["csecret", "yt-refresh", "yt-access", "cid"]) expect(text).not.toContain(secret);
  });

  test("validates the client config and clears it with empty fields", async () => {
    expect((await rejection(saveClientConfig("youtube", { clientId: "only-id" }))).message).toContain("both required");
    expect(await rejection(saveClientConfig("youtube", "nope"))).toBeInstanceOf(ValidationError);
    expect(await rejection(saveClientConfig("youtube", { clientId: 5, clientSecret: "x" }))).toBeInstanceOf(
      ValidationError,
    );
    await saveClientConfig("instagram", { clientId: "app", clientSecret: "s", configId: "cfg" });
    expect(accountStatus().instagram.configured).toBe(true);
    await saveClientConfig("instagram", { clientId: "", clientSecret: "" });
    expect(accountStatus().instagram.configured).toBe(false);
  });

  test("startConnect needs a saved client", () => {
    expect(() => startConnect("tiktok", redirect("tiktok"))).toThrow(ValidationError);
  });

  test("a new client id forgets the old tokens, disconnect keeps the client", async () => {
    await connect("youtube");
    await saveClientConfig("youtube", { clientId: "cid", clientSecret: "rotated-secret" });
    expect(accountStatus().youtube.connected).toBe(true);
    await saveClientConfig("youtube", { clientId: "other", clientSecret: "x" });
    expect(accountStatus().youtube).toEqual({ connected: false, configured: true });
    await connect("youtube");
    await disconnect("youtube");
    expect(accountStatus().youtube).toEqual({ connected: false, configured: true });
  });

  test("the state check rejects unknown, replayed and cancelled sign-ins", async () => {
    await saveClientConfig("youtube", { clientId: "cid", clientSecret: "csecret" });
    const { url } = startConnect("youtube", redirect("youtube"));
    const state = new URL(url).searchParams.get("state")!;
    mock.challenge = new URL(url).searchParams.get("code_challenge")!;

    expect(
      (
        await rejection(
          finishConnect("youtube", new URLSearchParams({ code: "good-code", state: "forged" }), redirect("youtube")),
        )
      ).message,
    ).toContain("expired or is unknown");
    expect(
      (await rejection(finishConnect("youtube", new URLSearchParams({ code: "good-code", state }), redirect("tiktok"))))
        .message,
    ).toContain("redirect address changed");

    const second = new URL(startConnect("youtube", redirect("youtube")).url);
    mock.challenge = second.searchParams.get("code_challenge")!;
    const secondState = second.searchParams.get("state")!;
    await finishConnect("youtube", new URLSearchParams({ code: "good-code", state: secondState }), redirect("youtube"));
    expect(
      await rejection(
        finishConnect("youtube", new URLSearchParams({ code: "good-code", state: secondState }), redirect("youtube")),
      ),
    ).toBeInstanceOf(ValidationError);

    const third = new URL(startConnect("youtube", redirect("youtube")).url);
    const cancelled = await rejection(
      finishConnect(
        "youtube",
        new URLSearchParams({
          error: "access_denied",
          error_description: "user said no",
          state: third.searchParams.get("state")!,
        }),
        redirect("youtube"),
      ),
    );
    expect(cancelled.message).toContain("user said no");
  });

  test("a failed code exchange stores nothing", async () => {
    await saveClientConfig("youtube", { clientId: "cid", clientSecret: "csecret" });
    const parsed = new URL(startConnect("youtube", redirect("youtube")).url);
    mock.challenge = "something-else";
    const failure = await rejection(
      finishConnect(
        "youtube",
        new URLSearchParams({ code: "good-code", state: parsed.searchParams.get("state")! }),
        redirect("youtube"),
      ),
    );
    expect(failure.message).toContain("bad code or verifier");
    expect(accountStatus().youtube.connected).toBe(false);
  });

  test("builds each platform's consent URL", async () => {
    await saveClientConfig("youtube", { clientId: "cid", clientSecret: "csecret" });
    await saveClientConfig("instagram", { clientId: "app", clientSecret: "s" });
    await saveClientConfig("tiktok", { clientId: "key", clientSecret: "s" });
    const youtube = new URL(startConnect("youtube", redirect("youtube")).url);
    expect(youtube.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/youtube.upload");
    expect(youtube.searchParams.get("access_type")).toBe("offline");
    expect(youtube.searchParams.get("code_challenge_method")).toBe("S256");
    expect(youtube.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4173/api/accounts/youtube/callback");

    const instagram = new URL(startConnect("instagram", redirect("instagram")).url);
    expect(instagram.pathname).toBe(`/${GRAPH_VERSION}/dialog/oauth`);
    expect(instagram.searchParams.get("scope")).toContain("instagram_content_publish");
    expect(instagram.searchParams.get("code_challenge")).toBeNull();

    await saveClientConfig("instagram", { clientId: "app", clientSecret: "s", configId: "cfg-1" });
    const business = new URL(startConnect("instagram", redirect("instagram")).url);
    expect(business.searchParams.get("config_id")).toBe("cfg-1");
    expect(business.searchParams.get("scope")).toBeNull();

    const tiktok = new URL(startConnect("tiktok", redirect("tiktok")).url);
    expect(tiktok.searchParams.get("client_key")).toBe("key");
    expect(tiktok.searchParams.get("scope")).toBe("video.upload");
    expect(tiktok.searchParams.get("code_challenge")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("token refresh", () => {
  test("Google: refreshes an expiring access token and saves it", async () => {
    mock.googleExpiresIn = 5; // inside the refresh margin
    await connect("youtube");
    const first = await accountCredentials("youtube");
    expect(first.accessToken).toBe("yt-access-1");
    expect(mock.googleRefreshes).toBe(1);
    expect(await readFile(accountsPath(), "utf8")).toContain("yt-access-1");
    // The refreshed token lives an hour: no second refresh.
    expect((await accountCredentials("youtube")).accessToken).toBe("yt-access-1");
    expect(mock.googleRefreshes).toBe(1);
  });

  test("a revoked Google grant forgets the account and asks to connect again", async () => {
    mock.googleExpiresIn = 5;
    await connect("youtube");
    const raw = JSON.parse(await readFile(accountsPath(), "utf8")) as { youtube: { tokens: { refreshToken: string } } };
    raw.youtube.tokens.refreshToken = "revoked";
    await writeFile(accountsPath(), JSON.stringify(raw));
    const failure = await rejection(accountCredentials("youtube"));
    expect(failure).toBeInstanceOf(ConflictError);
    expect(failure.message).toContain("Connect the account again");
    expect(accountStatus().youtube.connected).toBe(false);
  });

  test("TikTok: rotates the refresh token once even for parallel calls", async () => {
    mock.tiktokExpiresIn = 5;
    await connect("tiktok");
    const [a, b] = await Promise.all([accountCredentials("tiktok"), accountCredentials("tiktok")]);
    expect(a.accessToken).toBe("tt-access-1");
    expect(b.accessToken).toBe("tt-access-1");
    expect(mock.tiktokRefreshes).toBe(1);
    const saved = await readFile(accountsPath(), "utf8");
    expect(saved).toContain("tt-refresh-1");
    expect(saved).not.toContain("tt-refresh-0");
  });

  test("Instagram: exchanges the long-lived user token again a week before it expires", async () => {
    mock.metaExpiresIn = 3 * 24 * 3600;
    await connect("instagram");
    expect(mock.metaExchanges).toBe(1);
    expect(accountStatus().instagram).toEqual({ connected: true, configured: true, name: "@streamer" });
    mock.metaPages = [
      { id: "page-1", access_token: "page-token-1", instagram_business_account: { id: "ig-77", username: "streamer" } },
    ];
    mock.metaExpiresIn = 5_184_000;
    const credentials = await accountCredentials("instagram");
    expect(credentials).toEqual({ accessToken: "page-token-1", igUserId: "ig-77" });
    expect(mock.metaExchanges).toBe(2);
  });

  test("Instagram: an unexpired token stays in use when the refresh fails", async () => {
    mock.metaExpiresIn = 3 * 24 * 3600;
    await connect("instagram");
    mock.metaPages = []; // the refresh cannot find the account any more
    expect(await accountCredentials("instagram")).toEqual({ accessToken: "page-token-1", igUserId: "ig-77" });
    expect(accountStatus().instagram.connected).toBe(true);
  });

  test("Instagram: no linked professional account is a clear error", async () => {
    mock.metaPages = [{ id: "page-2", access_token: "t" }];
    await saveClientConfig("instagram", { clientId: "cid", clientSecret: "csecret" });
    const parsed = new URL(startConnect("instagram", redirect("instagram")).url);
    const failure = await rejection(
      finishConnect(
        "instagram",
        new URLSearchParams({ code: "good-code", state: parsed.searchParams.get("state")! }),
        redirect("instagram"),
      ),
    );
    expect(failure.message).toContain("no Instagram professional account");
    expect(accountStatus().instagram.connected).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

const refused = async (mutate: (clip: Clip) => void, expected: string, connected = true) => {
  const { projectId, clipId } = await makeClip(mutate);
  if (connected) await connect("youtube");
  mock.seen = [];
  const failure = await rejection(postClip(projectId, clipId, "youtube"));
  expect(failure).toBeInstanceOf(ConflictError);
  expect(failure.message).toContain(expected);
  expect(mock.seen).toHaveLength(0);
  expect(await postsOf(projectId)).toEqual([]);
};

describe("postClip refusals", () => {
  test("needs a finished render", () =>
    refused((clip) => {
      clip.render = { status: "rendering", progress: 0.4 };
    }, "Render the clip first"));

  test("needs a review", () =>
    refused((clip) => {
      delete clip.review;
    }, "passed the Advanced review"));

  test("refuses a review that wants changes", () =>
    refused((clip) => {
      clip.review!.status = "needs-review";
    }, "passed the Advanced review"));

  test("refuses a review of an older render", () =>
    refused((clip) => {
      clip.review!.renderedAt = "2025-12-31T00:00:00.000Z";
    }, "rendered again after its review"));

  test("needs a connected account", () => refused(() => {}, "YouTube is not connected", false));

  test("needs the rendered file", async () => {
    const { projectId, clipId, file } = await makeClip();
    await connect("youtube");
    await rm(file);
    expect((await rejection(postClip(projectId, clipId, "youtube"))).message).toContain("file is missing");
  });

  test("rejects an unknown platform and an unknown clip", async () => {
    const { projectId } = await makeClip();
    expect(await rejection(postClip(projectId, "clip01", "myspace" as PostPlatform))).toBeInstanceOf(ValidationError);
    expect((await rejection(postClip(projectId, "nope", "youtube"))).message).toContain("Clip not found");
  });

  test("postBlocker is null for a reviewed, rendered clip", async () => {
    const { projectId } = await makeClip();
    expect(postBlocker((await getProject(projectId)).clips[0]!, "youtube")).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// YouTube
// ---------------------------------------------------------------------------------------------

describe("YouTube upload", () => {
  test("builds the snippet from the generated Shorts text", async () => {
    const { projectId } = await makeClip();
    const clip = (await getProject(projectId)).clips[0]!;
    expect(youtubeSnippet(clip)).toEqual({
      title: "The shot nobody saw",
      description: "A wild clutch.\n\n#Shorts #gaming",
      tags: ["Shorts", "gaming"],
    });
    clip.social = null;
    expect(youtubeSnippet(clip)).toEqual({ title: "Insane clutch", description: "" });
  });

  test("uploads through a resumable session, private by default, and records the reported privacy", async () => {
    mock.googlePrivacy = "private";
    const { projectId, clipId } = await makeClip();
    await connect("youtube");

    const project = await postClip(projectId, clipId, "youtube");
    const post = project.clips[0]!.posts!.at(-1)!;
    expect(post).toMatchObject({
      platform: "youtube",
      status: "posted",
      remoteId: "vid123",
      url: "https://www.youtube.com/shorts/vid123",
      privacy: "private",
      renderedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(post.error).toBeUndefined();

    const init = mock.seen.find((entry) => entry.path === "/upload/youtube/v3/videos")!;
    expect(init.method).toBe("POST");
    expect(init.headers.get("X-Upload-Content-Length")).toBe(String(SIZE));
    expect(init.headers.get("X-Upload-Content-Type")).toBe("video/mp4");
    expect(init.json).toEqual({
      snippet: {
        title: "The shot nobody saw",
        description: "A wild clutch.\n\n#Shorts #gaming",
        tags: ["Shorts", "gaming"],
        categoryId: "20",
      },
      status: { privacyStatus: "private" },
    });
    const put = mock.seen.find((entry) => entry.path === "/yt-session/abc")!;
    expect(put.method).toBe("PUT");
    expect(put.bytes).toBe(SIZE);
  });

  test("stores 'public' when YouTube says the project is not forced private", async () => {
    mock.googlePrivacy = "public";
    const { projectId, clipId } = await makeClip();
    await connect("youtube");
    expect((await postClip(projectId, clipId, "youtube")).clips[0]!.posts![0]!.privacy).toBe("public");
  });

  test("resumes from the server's byte count after a 503", async () => {
    mock.youtubeFailFirstPut = true;
    const { projectId, clipId } = await makeClip();
    await connect("youtube");
    const project = await postClip(projectId, clipId, "youtube");
    expect(project.clips[0]!.posts![0]!.status).toBe("posted");
    const puts = calls("/yt-session/abc");
    expect(puts).toHaveLength(3); // full attempt (503), status check, resume
    expect(puts[1]!.headers.get("Content-Range")).toBe(`bytes */${SIZE}`);
    expect(puts[2]!.headers.get("Content-Range")).toBe(`bytes 100-${SIZE - 1}/${SIZE}`);
    expect(puts[2]!.bytes).toBe(SIZE - 100);
  });

  test("records an API failure on the clip, rethrows, and a retry replaces the failed entry", async () => {
    const { projectId, clipId } = await makeClip();
    await connect("youtube");
    // Break the saved access token so the init call is refused.
    const raw = JSON.parse(await readFile(accountsPath(), "utf8")) as { youtube: { tokens: { accessToken: string } } };
    raw.youtube.tokens.accessToken = "wrong";
    await writeFile(accountsPath(), JSON.stringify(raw));

    const failure = await rejection(postClip(projectId, clipId, "youtube"));
    expect(failure.message).toContain("HTTP 401");
    const failed = await postsOf(projectId);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: "error" });
    expect(failed[0]!.error).toContain("bad token");

    raw.youtube.tokens.accessToken = "yt-access-0";
    await writeFile(accountsPath(), JSON.stringify(raw));
    await postClip(projectId, clipId, "youtube");
    const retried = await postsOf(projectId);
    expect(retried).toHaveLength(1);
    expect(retried[0]!.status).toBe("posted");
  });

  test("refuses to post the same render twice", async () => {
    const { projectId, clipId } = await makeClip();
    await connect("youtube");
    await postClip(projectId, clipId, "youtube");
    mock.seen = [];
    expect((await rejection(postClip(projectId, clipId, "youtube"))).message).toContain("already on YouTube");
    expect(mock.seen).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Instagram
// ---------------------------------------------------------------------------------------------

describe("Instagram upload", () => {
  test("creates a resumable container, uploads, waits for FINISHED and publishes", async () => {
    const { projectId, clipId } = await makeClip();
    await connect("instagram");
    mock.seen = [];

    const project = await postClip(projectId, clipId, "instagram");
    expect(project.clips[0]!.posts![0]).toMatchObject({
      platform: "instagram",
      status: "posted",
      remoteId: "media-5",
      url: "https://www.instagram.com/reel/XYZ/",
    });

    const container = calls(`/${GRAPH_VERSION}/ig-77/media`)[0]!;
    expect(container.json).toEqual({
      media_type: "REELS",
      upload_type: "resumable",
      caption: "He hit the shot #gaming",
    });
    const upload = calls(`/ig-api-upload/${GRAPH_VERSION}/container-9`)[0]!;
    expect(upload.headers.get("Authorization")).toBe("OAuth page-token-1");
    expect(upload.headers.get("offset")).toBe("0");
    expect(upload.headers.get("file_size")).toBe(String(SIZE));
    expect(upload.bytes).toBe(SIZE);
    expect(mock.igPolls).toBe(3);
    expect(calls(`/${GRAPH_VERSION}/ig-77/media_publish`)[0]!.json).toEqual({ creation_id: "container-9" });
    // Order: container, upload, polls, publish.
    const order = mock.seen.map((entry) => entry.path);
    expect(order.indexOf(`/${GRAPH_VERSION}/ig-77/media`)).toBeLessThan(
      order.indexOf(`/ig-api-upload/${GRAPH_VERSION}/container-9`),
    );
    expect(order.indexOf(`/${GRAPH_VERSION}/container-9`)).toBeLessThan(
      order.indexOf(`/${GRAPH_VERSION}/ig-77/media_publish`),
    );
  });

  test("a Meta refusal is recorded with Meta's message", async () => {
    mock.igFailInit = true;
    const { projectId, clipId } = await makeClip();
    await connect("instagram");
    await rejection(postClip(projectId, clipId, "instagram"));
    const [post] = await postsOf(projectId);
    expect(post!.status).toBe("error");
    expect(post!.error).toContain("Page Publishing Authorization");
    expect(calls(`/${GRAPH_VERSION}/ig-77/media_publish`)).toHaveLength(0);
  });

  test("gives up when processing never finishes and does not publish", async () => {
    const { projectId, clipId } = await makeClip();
    await connect("instagram");
    const saved = tuning.pollTimeoutMs;
    tuning.pollTimeoutMs = 30;
    mock.igPolls = -1_000_000; // stays IN_PROGRESS
    try {
      const failure = await rejection(postClip(projectId, clipId, "instagram"));
      expect(failure.message).toContain("still processing");
    } finally {
      tuning.pollTimeoutMs = saved;
    }
    expect(calls(`/${GRAPH_VERSION}/ig-77/media_publish`)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// TikTok
// ---------------------------------------------------------------------------------------------

describe("TikTok inbox upload", () => {
  test("chunkPlan follows the transfer guide", () => {
    const MB = 1024 * 1024;
    expect(chunkPlan(3 * MB, 32 * MB)).toEqual({ chunkSize: 3 * MB, count: 1 });
    expect(chunkPlan(40 * MB, 32 * MB)).toEqual({ chunkSize: 40 * MB, count: 1 });
    // 100 MB: three chunks, the last one takes the 4 MB remainder.
    expect(chunkPlan(100 * MB, 32 * MB)).toEqual({ chunkSize: 32 * MB, count: 3 });
    expect(chunkPlan(12 * MB, 5 * MB)).toEqual({ chunkSize: 5 * MB, count: 2 });
  });

  test("sends a small file whole and reports a draft", async () => {
    const { projectId, clipId } = await makeClip();
    await connect("tiktok");
    mock.seen = [];
    const project = await postClip(projectId, clipId, "tiktok");
    expect(project.clips[0]!.posts![0]).toMatchObject({
      platform: "tiktok",
      status: "draft",
      remoteId: "v_inbox_file~v2.1",
    });
    expect(project.clips[0]!.posts![0]!.url).toBeUndefined();
    const init = calls("/v2/post/publish/inbox/video/init/")[0]!;
    expect(init.json).toEqual({
      source_info: { source: "FILE_UPLOAD", video_size: SIZE, chunk_size: SIZE, total_chunk_count: 1 },
    });
    expect(mock.tiktokPuts).toEqual([`bytes 0-${SIZE - 1}/${SIZE}|${SIZE}`]);
    expect(mock.tiktokPolls).toBe(2);
  });

  test("splits a large file into chunks; the last one absorbs the remainder", async () => {
    const MB = 1024 * 1024;
    const size = 12 * MB;
    const saved = tuning.tiktokChunkBytes;
    tuning.tiktokChunkBytes = 5 * MB;
    try {
      const { projectId, clipId } = await makeClip(() => {}, size);
      await connect("tiktok");
      await postClip(projectId, clipId, "tiktok");
      const init = calls("/v2/post/publish/inbox/video/init/")[0]!;
      expect(init.json).toEqual({
        source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: 5 * MB, total_chunk_count: 2 },
      });
      expect(mock.tiktokPuts).toEqual([
        `bytes 0-${5 * MB - 1}/${size}|${5 * MB}`,
        `bytes ${5 * MB}-${size - 1}/${size}|${7 * MB}`,
      ]);
    } finally {
      tuning.tiktokChunkBytes = saved;
    }
  }, 30_000);

  test("records TikTok's refusal and its processing failure", async () => {
    const { projectId, clipId } = await makeClip();
    await connect("tiktok");
    mock.tiktokInitStatus = 403;
    expect((await rejection(postClip(projectId, clipId, "tiktok"))).message).toContain("too many pending shares");
    expect((await postsOf(projectId))[0]).toMatchObject({ status: "error" });

    mock.tiktokInitStatus = 200;
    mock.tiktokFailStatus = true;
    expect((await rejection(postClip(projectId, clipId, "tiktok"))).message).toContain("duration_check_failed");
    const posts = await postsOf(projectId);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.error).toContain("duration_check_failed");
  });
});
