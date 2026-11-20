import { mkdir, rename, stat } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  accountStatus,
  disconnect,
  finishConnect,
  isPostPlatform,
  PLATFORM_LABELS,
  POST_PLATFORMS,
  redirectUriFor,
  saveClientConfig,
  startConnect,
} from "../core/accounts";
import { generateEdit } from "../core/autoedit";
import { FONTS_DIR, HOST, MODELS_DIR, PORT, VERSION, WORKSPACE_DIR, projectPaths } from "../core/config";
import { checkDeps } from "../core/doctor";
import { grabJpeg } from "../core/frames";
import {
  cancelAll,
  cancelPosts,
  cancelProject,
  cancelRenders,
  cancelReviews,
  clipJobBlocker,
  enqueuePipeline,
  enqueuePost,
  enqueueRender,
  enqueueReview,
  recoverInterrupted,
} from "../core/jobs";
import {
  addLibraryItem,
  libraryPath,
  listLibrary,
  removeLibraryItem,
  renameLibraryItem,
  setLibraryMood,
} from "../core/library";
import { testLlm } from "../core/llm";
import {
  addAsset,
  addClip,
  ASSET_TYPES,
  assetsDir,
  clampFrameTime,
  forgetThumbnailCandidates,
  generateThumbnail,
  MAX_ASSET_BYTES,
  parseClipPatch,
  parseOptions,
  parseProjectPatch,
  patchClip,
  patchProject,
  removeClip,
  thumbnailCandidates,
} from "../core/pipeline";
import { planClip } from "../core/planner";
import { revealInFileManager } from "../core/reveal";
import { addRule } from "../core/rules";
import { advancedOn, getSettings, llmConfigured, publicSettings, updateSettings } from "../core/settings";
import { generateSocial } from "../core/social";
import {
  ConflictError,
  createProject,
  deleteProject,
  getProject,
  listProjects,
  NotFoundError,
  PayloadTooLargeError,
  subscribe,
  ValidationError,
} from "../core/store";
import {
  listWhisperModels,
  speakerModelStatus,
  startSpeakerModelDownload,
  startWhisperDownload,
} from "../core/whisper-models";
import { LIBRARY_LIMITS, LIBRARY_TYPES } from "../shared/library";
import {
  MUSIC_MOODS,
  STAGE_ORDER,
  type PostPlatform,
  type Project,
  type SourceMeta,
  type StageId,
} from "../shared/types";
import index from "../web/index.html";

const EVENT_MIN_INTERVAL_MS = 200;
const EVENT_POLL_MS = 1000;
const EVENT_HEARTBEAT_MS = 15_000;

function errorResponse(error: unknown): Response {
  if (error instanceof NotFoundError) return Response.json({ error: error.message }, { status: 404 });
  if (error instanceof ForbiddenError) return Response.json({ error: error.message }, { status: 403 });
  if (error instanceof ValidationError) return Response.json({ error: error.message }, { status: 400 });
  if (error instanceof ConflictError) return Response.json({ error: error.message }, { status: 409 });
  if (error instanceof PayloadTooLargeError) return Response.json({ error: error.message }, { status: 413 });
  console.error(error);
  return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);
const ALLOWED_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", HOST.includes(":") ? `[${HOST}]` : HOST]);

const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/i;
/** Raw image bodies of the project asset route. */
const IMAGE_CONTENT_TYPE = new RegExp(`^(${Object.keys(ASSET_TYPES).join("|")})\\s*(;|$)`, "i");
/** Raw bodies of the media library route: sounds, stickers and intro/outro videos. */
const LIBRARY_CONTENT_TYPE = new RegExp(`^(${Object.keys(LIBRARY_TYPES).join("|")})\\s*(;|$)`, "i");
const JSON_LABEL = "application/json";
const ASSET_LABEL = Object.keys(ASSET_TYPES).join(", ");
const LIBRARY_LABEL = Object.keys(LIBRARY_TYPES).join(", ");

/**
 * The server only listens locally, but any web page the user visits can still make their browser talk to it
 * (cross-site requests, DNS rebinding). Returns a rejection for requests that did not come from our own UI or a plain client.
 * Requests with a body must carry `bodyType` as Content-Type.
 */
function rejectUnsafe(req: Request, bodyType: RegExp, label: string): Response | null {
  const host = req.headers.get("host") ?? "";
  if (!WILDCARD_HOSTS.has(HOST)) {
    let hostname = "";
    try {
      hostname = new URL(`http://${host}`).hostname;
    } catch {
      // malformed Host header: rejected below
    }
    if (!ALLOWED_HOSTNAMES.has(hostname))
      return Response.json({ error: `Host "${host}" is not allowed` }, { status: 403 });
  }
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== `http://${host}`) {
    return Response.json({ error: `Cross-origin request from "${origin}" is not allowed` }, { status: 403 });
  }
  const hasBody = req.headers.has("transfer-encoding") || Number(req.headers.get("content-length") ?? 0) > 0;
  if (
    (req.method === "POST" || req.method === "PATCH" || req.method === "PUT") &&
    hasBody &&
    !bodyType.test(req.headers.get("content-type") ?? "")
  ) {
    return Response.json({ error: `Content-Type must be ${label}` }, { status: 415 });
  }
  return null;
}

/** Applies the request checks, runs a handler and turns thrown errors into `{ error }` responses. */
async function api(
  req: Request,
  handler: () => Promise<Response> | Response,
  bodyType = JSON_CONTENT_TYPE,
  label = JSON_LABEL,
): Promise<Response> {
  const rejected = rejectUnsafe(req, bodyType, label);
  if (rejected) return rejected;
  try {
    return await handler();
  } catch (error) {
    return errorResponse(error);
  }
}

class ForbiddenError extends Error {}

/**
 * Opening Finder/Explorer happens on the machine running the server. With `HOST=0.0.0.0` other devices on the network
 * can reach the UI, and they must not pop windows on this one.
 */
function requireLocalUser(req: Request, srv: Bun.Server<undefined>): void {
  const address = srv.requestIP(req)?.address ?? "";
  const local = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  if (!local) throw new ForbiddenError("Opening the file manager only works on the computer running gaming-clip");
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.trim() === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ValidationError("Request body must be valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

/** Raw request body, refused as soon as it passes `limit` bytes (also for chunked bodies without a Content-Length). */
async function readBytes(req: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = () => new PayloadTooLargeError(`The upload is larger than ${limit / 1024 / 1024} MB`);
  if (Number(req.headers.get("content-length") ?? 0) > limit) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function requireNumber(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ValidationError(`${key} must be a number`);
  return value;
}

function noUnknownKeys(body: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new ValidationError(`Unknown field "${key}" (allowed: ${allowed.join(", ")})`);
  }
}

/** A plain file name: no separators, no traversal, not hidden (partial renders start with a dot). */
function plainFileName(name: string): string {
  if (name === "" || name.startsWith(".") || name !== basename(name) || name.includes("\\") || name.includes("\0")) {
    throw new NotFoundError(`File not found: ${name}`);
  }
  return name;
}

async function serveFile(path: string, headers: Record<string, string> = {}): Promise<Response> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new NotFoundError("File not found");
  // Bun answers Range requests (206 + Content-Range + Accept-Ranges) itself for file bodies.
  return new Response(Bun.file(path), { headers });
}

const thumbnails = new Map<string, Promise<string>>();

/** JPEG at 10% of the video, cached next to the source; regenerated when the source is newer. */
function ensureThumbnail(project: Project): Promise<string> {
  const pending = thumbnails.get(project.id);
  if (pending) return pending;
  const paths = projectPaths(project.id);
  const path = join(paths.dir, "thumbnail.jpg");
  const job = (async () => {
    const [thumb, source] = await Promise.all([stat(path).catch(() => null), stat(paths.source).catch(() => null)]);
    if (!source) throw new NotFoundError("Source not downloaded yet");
    if (thumb && thumb.mtimeMs >= source.mtimeMs) return path;
    const bytes = await grabJpeg(paths.source, (project.source?.duration ?? 0) * 0.1, 480);
    const tmp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    await Bun.write(tmp, bytes);
    await rename(tmp, path);
    return path;
  })().finally(() => thumbnails.delete(project.id));
  thumbnails.set(project.id, job);
  return job;
}

/** Refuses an edit/removal that would race a review (which rewrites the clip) or an upload (which reads its file). */
async function requireClipEditable(projectId: string, clipId: string): Promise<void> {
  const project = await getProject(projectId);
  const clip = project.clips.find((candidate) => candidate.id === clipId);
  if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
  const blocker = clipJobBlocker(projectId, clip);
  if (blocker) throw new ConflictError(blocker);
}

function requireDownloaded(project: Project): SourceMeta {
  if (project.stages.download.status !== "done" || !project.source)
    throw new NotFoundError("Source not downloaded yet");
  return project.source;
}

/** SSE: a snapshot now, then the latest state after every change (in-process or by another process). */
async function projectEvents(req: Request, server: Bun.Server<undefined>, id: string): Promise<Response> {
  await getProject(id);
  server.timeout(req, 0);
  const jsonPath = projectPaths(id).json;
  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let lastSent = 0;
      let lastPayload = "";
      let lastMtime = 0;
      let timer: NodeJS.Timeout | undefined;

      const send = (text: string) => {
        if (!closed) controller.enqueue(encoder.encode(text));
      };
      const close = () => {
        if (closed) return;
        cleanup();
        controller.close();
      };
      const flush = async () => {
        timer = undefined;
        if (closed) return;
        try {
          // Stat before reading: a write landing in between is picked up by the next poll.
          lastMtime = (await stat(jsonPath)).mtimeMs;
          const payload = JSON.stringify(await getProject(id));
          lastSent = Date.now();
          if (payload === lastPayload) return;
          lastPayload = payload;
          send(`event: project\ndata: ${payload}\n\n`);
        } catch (error) {
          if (error instanceof NotFoundError || (error as NodeJS.ErrnoException).code === "ENOENT") close();
          else console.error("event stream read failed:", error);
        }
      };
      /** Trailing-edge throttle: at most one event per interval, always carrying the latest state. */
      const schedule = () => {
        if (closed || timer !== undefined) return;
        timer = setTimeout(() => void flush(), Math.max(0, lastSent + EVENT_MIN_INTERVAL_MS - Date.now()));
      };

      const unsubscribe = subscribe((project) => {
        if (project.id === id) schedule();
      });
      const poll = setInterval(() => {
        void stat(jsonPath)
          .catch(() => null)
          .then((info) => {
            if (!info || info.mtimeMs !== lastMtime) schedule();
          });
      }, EVENT_POLL_MS);
      const heartbeat = setInterval(() => send(": ping\n\n"), EVENT_HEARTBEAT_MS);
      cleanup = () => {
        closed = true;
        clearTimeout(timer);
        clearInterval(poll);
        clearInterval(heartbeat);
        unsubscribe();
      };
      void flush();
    },
    cancel() {
      cleanup();
    },
  });
  req.signal.addEventListener("abort", () => cleanup(), { once: true });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

/** Settings for the UI (the API key is never included) plus read-only facts about this installation. */
function settingsResponse(port: number | undefined): Response {
  return Response.json({
    ...publicSettings(),
    info: { port, host: HOST, workspace: WORKSPACE_DIR, models: MODELS_DIR, version: VERSION },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Advanced-only routes answer 400 with the way to turn the feature on, never a generic error. */
function requireAdvancedMode(what: string): void {
  if (!getSettings().values.advancedMode) {
    throw new ValidationError(
      `${what} is part of Advanced mode: turn on the master switch in Settings > Advanced first`,
    );
  }
}

function postPlatform(value: string): PostPlatform {
  if (!isPostPlatform(value)) {
    throw new ValidationError(`Unknown platform "${value}" (${POST_PLATFORMS.join(", ")})`);
  }
  return value;
}

/** Account status and the exact redirect URI each platform must be registered with. Never carries a secret. */
function accountsResponse(port: number): Response {
  const redirectUris = {} as Record<PostPlatform, string>;
  for (const platform of POST_PLATFORMS) redirectUris[platform] = redirectUriFor(platform, port);
  return Response.json({ accounts: accountStatus(), redirectUris });
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function callbackPage(message: string, status = 200): Response {
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>gaming-clip</title></head>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem">
<p>${message.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]!)}</p>
</body>
</html>`;
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

/** The platform redirects the user's browser here; the answer is a page a person reads, not JSON. */
async function accountsCallback(req: Request & { params: { platform: string } }, port: number): Promise<Response> {
  const rejected = rejectUnsafe(req, JSON_CONTENT_TYPE, JSON_LABEL);
  if (rejected) return callbackPage("This request was not allowed.", rejected.status);
  try {
    const platform = postPlatform(req.params.platform);
    await finishConnect(platform, new URL(req.url).searchParams, redirectUriFor(platform, port));
    return callbackPage(`Connected to ${PLATFORM_LABELS[platform]}. You can close this tab.`);
  } catch (error) {
    return callbackPage(`Connection failed: ${errorMessage(error)}`, error instanceof ValidationError ? 400 : 502);
  }
}

export async function startServer(port: number = PORT): Promise<Bun.Server<undefined>> {
  await recoverInterrupted();

  const server = Bun.serve({
    hostname: HOST,
    port,
    // Bun closes a request that is silent for 10 s by default ("timed out a request after 10 seconds",
    // ECONNRESET in the browser). Several routes are slow by design: AI calls (post text, highlights, "Test")
    // and frame extraction from long videos. 255 s is Bun's maximum; the event stream turns it off itself.
    idleTimeout: 255,
    // Opt-in only: Bun's dev mode (HMR) ties the process to the browser tab and can exit when the
    // tab goes away, which would kill queued renders. `bun run dev` sets NODE_ENV=development.
    development: Bun.env.NODE_ENV === "development",
    routes: {
      // Bun bundles the HTML import (with Tailwind, through bunfig.toml) when the server starts.
      "/": index,
      "/project/*": index,

      "/api/health": {
        GET: (req) => api(req, async () => Response.json({ deps: await checkDeps(), llm: llmConfigured() })),
      },

      "/api/settings": {
        GET: (req, srv) => api(req, () => settingsResponse(srv.port)),
        PATCH: (req, srv) =>
          api(req, async () => {
            await updateSettings(await readBody(req));
            return settingsResponse(srv.port);
          }),
      },

      "/api/settings/test-ai": {
        POST: (req) => api(req, async () => Response.json(await testLlm())),
      },

      "/api/settings/whisper-models": {
        GET: (req) => api(req, async () => Response.json(await listWhisperModels())),
      },

      "/api/settings/whisper-models/:name/download": {
        POST: (req) =>
          api(req, async () => {
            await startWhisperDownload(req.params.name);
            return Response.json(await listWhisperModels(), { status: 202 });
          }),
      },

      "/api/settings/speaker-models": {
        GET: (req) => api(req, async () => Response.json(await speakerModelStatus())),
      },

      "/api/settings/speaker-models/download": {
        POST: (req) =>
          api(req, async () => {
            await startSpeakerModelDownload();
            return Response.json(await speakerModelStatus(), { status: 202 });
          }),
      },

      "/api/accounts": {
        GET: (req, srv) =>
          api(req, () => {
            requireAdvancedMode("Posting accounts");
            return accountsResponse(srv.port ?? PORT);
          }),
      },

      "/api/accounts/:platform/config": {
        PUT: (req, srv) =>
          api(req, async () => {
            requireAdvancedMode("Posting accounts");
            const platform = postPlatform(req.params.platform);
            const body = await readBody(req);
            noUnknownKeys(body, ["clientId", "clientSecret", "configId"]);
            await saveClientConfig(platform, body);
            return accountsResponse(srv.port ?? PORT);
          }),
      },

      "/api/accounts/:platform/connect": {
        POST: (req, srv) =>
          api(req, () => {
            requireAdvancedMode("Posting accounts");
            const platform = postPlatform(req.params.platform);
            return Response.json(startConnect(platform, redirectUriFor(platform, srv.port ?? PORT)));
          }),
      },

      "/api/accounts/:platform/callback": {
        GET: (req, srv) => accountsCallback(req, srv.port ?? PORT),
      },

      "/api/accounts/:platform": {
        DELETE: (req, srv) =>
          api(req, async () => {
            requireAdvancedMode("Posting accounts");
            await disconnect(postPlatform(req.params.platform));
            return accountsResponse(srv.port ?? PORT);
          }),
      },

      "/api/rules": {
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["complaint"]);
            if (typeof body.complaint !== "string" || body.complaint.trim() === "") {
              throw new ValidationError("complaint must be a non-empty string");
            }
            return Response.json(await addRule(body.complaint.trim(), req.signal));
          }),
      },

      "/api/projects": {
        GET: (req) => api(req, async () => Response.json(await listProjects())),
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["inputs", "options"]);
            const { inputs } = body;
            if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 50) {
              throw new ValidationError("inputs must be a non-empty array of at most 50 URLs or file paths");
            }
            const cleaned = inputs.map((input) => {
              if (typeof input !== "string" || input.trim() === "")
                throw new ValidationError("Every input must be a non-empty string");
              return input.trim();
            });
            const options = parseOptions(body.options ?? {});
            const projects: Project[] = [];
            for (const input of cleaned) {
              const created = await createProject(input, options);
              projects.push((await enqueuePipeline(created.id)).project);
            }
            return Response.json(projects, { status: 201 });
          }),
      },

      "/api/projects/:id": {
        GET: (req) => api(req, async () => Response.json(await getProject(req.params.id))),
        DELETE: (req) =>
          api(req, async () => {
            await getProject(req.params.id);
            await cancelProject(req.params.id);
            await deleteProject(req.params.id);
            forgetThumbnailCandidates(req.params.id);
            return new Response(null, { status: 204 });
          }),
        PATCH: (req) =>
          api(req, async () => {
            const current = await getProject(req.params.id);
            const patch = parseProjectPatch(await readBody(req), current.source);
            return Response.json(await patchProject(req.params.id, patch));
          }),
      },

      "/api/projects/:id/assets": {
        POST: (req) =>
          api(
            req,
            async () => {
              await getProject(req.params.id);
              const bytes = await readBytes(req, MAX_ASSET_BYTES);
              return Response.json(
                { file: await addAsset(req.params.id, bytes, req.headers.get("content-type") ?? "") },
                { status: 201 },
              );
            },
            IMAGE_CONTENT_TYPE,
            ASSET_LABEL,
          ),
      },

      "/api/library": {
        GET: (req) => api(req, async () => Response.json(await listLibrary())),
        POST: (req) =>
          api(
            req,
            async () => {
              const contentType = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
              const kind = LIBRARY_TYPES[contentType]?.kind;
              if (!kind) throw new ValidationError(`Content-Type must be one of ${LIBRARY_LABEL}`);
              const query = new URL(req.url).searchParams;
              // A sound uploaded with a mood is a music bed: it may be longer and bigger than a plain sound.
              const mood = query.get("mood");
              const bytes = await readBytes(
                req,
                mood === null ? LIBRARY_LIMITS.bytes[kind] : LIBRARY_LIMITS.music.bytes,
              );
              // The browser sends the picked file's name; its known media extension is dropped from the label.
              const raw = (query.get("name") ?? "").trim();
              const extension = /\.([a-z0-9]{1,5})$/i.exec(raw);
              const known =
                extension !== null &&
                Object.values(LIBRARY_TYPES).some((type) => type.ext === `.${extension[1]!.toLowerCase()}`);
              const name = known ? raw.slice(0, extension.index) : raw;
              return Response.json(await addLibraryItem(bytes, contentType, name, mood ?? undefined), { status: 201 });
            },
            LIBRARY_CONTENT_TYPE,
            LIBRARY_LABEL,
          ),
      },

      "/api/library/:file": {
        PATCH: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["name", "mood"]);
            if (body.name === undefined && body.mood === undefined) {
              throw new ValidationError("Give a name, a mood, or both");
            }
            if (body.mood !== undefined) {
              requireAdvancedMode("Music moods");
              const mood = body.mood;
              if (mood !== null && (typeof mood !== "string" || !(MUSIC_MOODS as readonly string[]).includes(mood))) {
                throw new ValidationError(`mood must be one of ${MUSIC_MOODS.join(", ")} or null`);
              }
            }
            if (body.name !== undefined && typeof body.name !== "string")
              throw new ValidationError("name must be a string");
            // Mood first: it checks the kind and length of the sound, which the new name cannot affect.
            if (body.mood !== undefined) {
              const item = await setLibraryMood(req.params.file, body.mood);
              if (body.name === undefined) return Response.json(item);
            }
            return Response.json(await renameLibraryItem(req.params.file, body.name as string));
          }),
        DELETE: (req) =>
          api(req, async () => {
            await removeLibraryItem(req.params.file);
            return new Response(null, { status: 204 });
          }),
      },

      "/api/projects/:id/rerun": {
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["from", "options"]);
            const from = body.from as StageId;
            if (!STAGE_ORDER.includes(from)) throw new ValidationError(`from must be one of ${STAGE_ORDER.join(", ")}`);
            const current = await getProject(req.params.id);
            const options = body.options === undefined ? undefined : parseOptions(body.options, current.options);
            return Response.json((await enqueuePipeline(req.params.id, { from }, options)).project);
          }),
      },

      "/api/projects/:id/transcript": {
        GET: (req) =>
          api(req, async () => {
            await getProject(req.params.id);
            const file = projectPaths(req.params.id).transcript;
            if (!(await Bun.file(file).exists())) throw new NotFoundError("Transcript is not ready yet");
            return new Response(Bun.file(file), { headers: { "Content-Type": "application/json" } });
          }),
      },

      "/api/projects/:id/clips": {
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["start", "end", "title"]);
            if (body.title !== undefined && typeof body.title !== "string")
              throw new ValidationError("title must be a string");
            await getProject(req.params.id);
            return Response.json(
              await addClip(req.params.id, requireNumber(body, "start"), requireNumber(body, "end"), body.title),
            );
          }),
      },

      "/api/projects/:id/clips/:clipId": {
        PATCH: (req) =>
          api(req, async () => {
            await requireClipEditable(req.params.id, req.params.clipId);
            return Response.json(
              await patchClip(req.params.id, req.params.clipId, parseClipPatch(await readBody(req))),
            );
          }),
        DELETE: (req) =>
          api(req, async () => {
            await requireClipEditable(req.params.id, req.params.clipId);
            return Response.json(await removeClip(req.params.id, req.params.clipId));
          }),
      },

      "/api/projects/:id/clips/:clipId/autoedit": {
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["replace"]);
            if (body.replace !== undefined && typeof body.replace !== "boolean")
              throw new ValidationError("replace must be true or false");
            return Response.json(
              await generateEdit(req.params.id, req.params.clipId, { replace: body.replace }, req.signal),
            );
          }),
      },

      "/api/projects/:id/clips/:clipId/plan": {
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, []);
            // Synchronous like autoedit: the request holds until the model answered and the timeline is saved.
            const { project } = await planClip(req.params.id, req.params.clipId, { signal: req.signal });
            return Response.json(project);
          }),
      },

      "/api/projects/:id/clips/:clipId/review": {
        POST: (req) =>
          api(req, async () => {
            // Refuse before queueing: a job that only fails after it started would answer 202 and hide the reason.
            if (!advancedOn("review")) {
              throw new ValidationError(
                "The review needs Advanced mode with the review feature on and an AI set up (Settings > Advanced)",
              );
            }
            const body = await readBody(req);
            noUnknownKeys(body, []);
            return Response.json(await enqueueReview(req.params.id, req.params.clipId), { status: 202 });
          }),
      },

      "/api/projects/:id/clips/:clipId/post": {
        POST: (req) =>
          api(req, async () => {
            requireAdvancedMode("Posting");
            const body = await readBody(req);
            noUnknownKeys(body, ["platform"]);
            if (typeof body.platform !== "string") {
              throw new ValidationError(`platform must be one of ${POST_PLATFORMS.join(", ")}`);
            }
            const project = await enqueuePost(req.params.id, req.params.clipId, postPlatform(body.platform));
            return Response.json(project, { status: 202 });
          }),
      },

      "/api/projects/:id/clips/:clipId/thumbnail": {
        POST: (req) => api(req, async () => Response.json(await generateThumbnail(req.params.id, req.params.clipId))),
      },

      "/api/projects/:id/clips/:clipId/thumbnail/candidates": {
        GET: (req) => api(req, async () => Response.json(await thumbnailCandidates(req.params.id, req.params.clipId))),
      },

      "/api/projects/:id/clips/:clipId/social": {
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["language"]);
            if (body.language !== undefined && typeof body.language !== "string")
              throw new ValidationError('language must be a string like "en"');
            return Response.json(
              await generateSocial(req.params.id, req.params.clipId, { language: body.language }, req.signal),
            );
          }),
      },

      "/api/projects/:id/clips/:clipId/reveal": {
        POST: (req, srv) =>
          api(req, async () => {
            requireLocalUser(req, srv);
            const project = await getProject(req.params.id);
            const clip = project.clips.find((candidate) => candidate.id === req.params.clipId);
            if (!clip) throw new NotFoundError(`Clip not found: ${req.params.clipId}`);
            if (clip.render.status !== "done" || !clip.render.file)
              throw new ConflictError("Render the clip first: there is no video file yet");
            await revealInFileManager(join(projectPaths(project.id).clipsDir, basename(clip.render.file)));
            return new Response(null, { status: 204 });
          }),
      },

      "/api/projects/:id/reveal": {
        POST: (req, srv) =>
          api(req, async () => {
            requireLocalUser(req, srv);
            await getProject(req.params.id);
            const { clipsDir } = projectPaths(req.params.id);
            await mkdir(clipsDir, { recursive: true });
            await revealInFileManager(clipsDir);
            return new Response(null, { status: 204 });
          }),
      },

      "/api/projects/:id/render": {
        POST: (req) =>
          api(req, async () => {
            const body = await readBody(req);
            noUnknownKeys(body, ["clipIds"]);
            const project = await getProject(req.params.id);
            let clipIds: string[];
            if (body.clipIds === undefined) {
              clipIds = project.clips.filter((clip) => clip.selected).map((clip) => clip.id);
            } else if (Array.isArray(body.clipIds) && body.clipIds.every((clipId) => typeof clipId === "string")) {
              clipIds = body.clipIds;
            } else {
              throw new ValidationError("clipIds must be an array of clip ids");
            }
            if (clipIds.length === 0) throw new ValidationError("No clips to render: select at least one clip");
            return Response.json(await enqueueRender(req.params.id, clipIds));
          }),
      },

      "/api/projects/:id/render/cancel": {
        POST: (req) =>
          api(req, async () => {
            await getProject(req.params.id);
            await cancelRenders(req.params.id);
            return Response.json(await getProject(req.params.id));
          }),
      },

      "/api/projects/:id/review/cancel": {
        POST: (req) =>
          api(req, async () => {
            await getProject(req.params.id);
            await cancelReviews(req.params.id);
            return Response.json(await getProject(req.params.id));
          }),
      },

      "/api/projects/:id/post/cancel": {
        POST: (req) =>
          api(req, async () => {
            await getProject(req.params.id);
            await cancelPosts(req.params.id);
            return Response.json(await getProject(req.params.id));
          }),
      },

      "/api/projects/:id/events": {
        GET: (req, server) => api(req, () => projectEvents(req, server, req.params.id)),
      },

      "/media/library/:file": {
        GET: (req, srv) =>
          api(req, async () => {
            // Sound effects and stickers stream like source media, and a paused player keeps its request open.
            srv.timeout(req, 0);
            return serveFile(libraryPath(plainFileName(req.params.file)), {
              "Cache-Control": "no-cache",
              "X-Content-Type-Options": "nosniff",
            });
          }),
      },

      "/media/:id/source": {
        GET: (req, srv) =>
          api(req, async () => {
            // A paused player stops reading for as long as the user likes; the browser resumes with a new Range.
            srv.timeout(req, 0);
            requireDownloaded(await getProject(req.params.id));
            return serveFile(projectPaths(req.params.id).source, { "Cache-Control": "no-cache" });
          }),
      },

      "/media/:id/thumbnail": {
        GET: (req) =>
          api(req, async () => {
            const project = await getProject(req.params.id);
            requireDownloaded(project);
            return serveFile(await ensureThumbnail(project), { "Cache-Control": "no-cache" });
          }),
      },

      "/media/:id/frame": {
        GET: (req) =>
          api(req, async () => {
            const project = await getProject(req.params.id);
            const source = requireDownloaded(project);
            const query = new URL(req.url).searchParams;
            const t = Number(query.get("t") ?? "");
            if (query.get("t") === null || query.get("t") === "" || !Number.isFinite(t) || t < 0) {
              throw new ValidationError("t must be a time in seconds >= 0");
            }
            const width = query.get("w") === null ? 960 : Number(query.get("w"));
            // The preview needs a full-resolution frame, but never an upscaled one.
            if (!Number.isInteger(width) || width < 16 || width > source.width) {
              throw new ValidationError(`w must be an integer between 16 and ${source.width}`);
            }
            const bytes = await grabJpeg(projectPaths(project.id).source, clampFrameTime(t, source.duration), width);
            // grabJpeg's bytes come from Response.bytes(): never SharedArrayBuffer-backed.
            return new Response(bytes as Uint8Array<ArrayBuffer>, {
              headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600" },
            });
          }),
      },

      "/media/:id/assets/:file": {
        GET: (req) =>
          api(req, async () => {
            await getProject(req.params.id);
            const file = plainFileName(req.params.file);
            return serveFile(join(assetsDir(req.params.id), file), {
              "Cache-Control": "no-cache",
              "X-Content-Type-Options": "nosniff",
            });
          }),
      },

      "/media/:id/clips/:file": {
        GET: (req, srv) =>
          api(req, async () => {
            srv.timeout(req, 0);
            await getProject(req.params.id);
            const file = plainFileName(req.params.file);
            const headers: Record<string, string> = { "Cache-Control": "no-cache" };
            if (new URL(req.url).searchParams.get("download") === "1") {
              headers["Content-Disposition"] = `attachment; filename="${file.replace(/["\\]/g, "_")}"`;
            }
            return serveFile(join(projectPaths(req.params.id).clipsDir, file), headers);
          }),
      },

      "/fonts/:file": {
        GET: (req) =>
          api(req, () =>
            serveFile(join(FONTS_DIR, plainFileName(req.params.file)), { "Cache-Control": "public, max-age=86400" }),
          ),
      },
    },
    fetch: () => Response.json({ error: "Not found" }, { status: 404 }),
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      console.error(`Received ${signal}: cancelling jobs and shutting down`);
      // Kill running ffmpeg/whisper children and reset their state instead of leaving orphans behind.
      void cancelAll().finally(() => process.exit(0));
    });
  }

  console.log(`gaming-clip UI: http://${HOST === "127.0.0.1" ? "localhost" : HOST}:${server.port}`);
  return server;
}

if (import.meta.main) await startServer();
