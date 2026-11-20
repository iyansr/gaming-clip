import { basename, extname, join } from "node:path";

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
  type AccountStatus,
} from "./core/accounts";
import { generateEdit } from "./core/autoedit";
import { BIN, PLATFORM, PORT, projectPaths, VERSION } from "./core/config";
import { checkDeps } from "./core/doctor";
import { run } from "./core/exec";
import { grabJpeg } from "./core/frames";
import { formatTranscript } from "./core/highlights";
import { addLibraryItem, listLibrary, removeLibraryItem, renameLibraryItem, setLibraryMood } from "./core/library";
import {
  addClip,
  clampFrameTime,
  forgetThumbnailCandidates,
  formatClock,
  generateThumbnail,
  parseOptions,
  parseRect,
  parseSettingsPatch,
  parseThumbnailPatch,
  parseTimeline,
  patchClip,
  patchProject,
  removeClip,
  removeOutputs,
  renderProjectClip,
  replaceGeneratedClips,
  runPipeline,
  selectClips,
  updateSettings,
  type ClipFields,
  type PipelineOptions,
} from "./core/pipeline";
import { planClip } from "./core/planner";
import { postClip } from "./core/post";
import { describeQa } from "./core/qa";
import { MAX_REVIEW_ROUNDS, REVIEW_LIMITS, reviewClip } from "./core/review";
import { addRule } from "./core/rules";
import { getSettings } from "./core/settings";
import { runSetup } from "./core/setup";
import { generateSocial, resolveLanguage } from "./core/social";
import {
  createProject,
  deleteProject,
  getProject,
  listProjects,
  NotFoundError,
  subscribe,
  updateProject,
  ValidationError,
} from "./core/store";
import { LIBRARY_LIMITS, LIBRARY_TYPES } from "./shared/library";
import { DONATE_URL, SPONSOR_URL } from "./shared/project";
import { postText, youtubeDescriptionText } from "./shared/social";
import { THUMBNAIL_STYLES } from "./shared/thumbnail";
import {
  STAGE_ORDER,
  type Clip,
  type ClipPost,
  type ClipReview,
  type ClipSocial,
  type LoudnessEnvelope,
  type PostPlatform,
  type Project,
  type ReviewFault,
  type StageId,
  type TimelineItem,
  type Transcript,
} from "./shared/types";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Advanced-only commands answer with the way to turn the feature on, never a generic failure. */
function requireAdvanced(what: string): void {
  if (!getSettings().values.advancedMode) {
    throw new Error(`${what} is part of Advanced mode: turn on the master switch in Settings > Advanced first`);
  }
}

function platformArg(value: string | undefined): PostPlatform {
  if (value === undefined) throw new UsageError(`Missing platform (${POST_PLATFORMS.join(", ")})`);
  if (!isPostPlatform(value)) throw new UsageError(`Unknown platform "${value}" (${POST_PLATFORMS.join(", ")})`);
  return value;
}

const USAGE = `Usage: bun run clip <command> [options]

  clip doctor                                  dependency table; exit 1 if anything is missing
  clip setup                                   download missing tools (ffmpeg, yt-dlp, whisper-cli) and models
  clip serve [--port N]                        start the web UI server
  clip new <url|file>... [--lang auto] [--clips auto|N] [--min 20] [--max 60] [--no-highlights] [--advanced]
                                               create project(s) and run the pipeline to completion
                                               (--json prints an array of projects). --clips auto (the
                                               default) lets the engine choose how many moments are worth posting.
                                               --advanced turns Advanced mode on for this run (the feature checkboxes in
                                               Settings still choose what runs)
  clip rerun <id> [--from <stage>] [--clips auto|N] [--min S] [--max S] [--no-highlights] [--advanced]
                                               run the pipeline again: without --from it resumes at the first
                                               unfinished stage (retry after a failure); stages: download,
                                               transcribe, highlights, webcam. Rerunning highlights replaces non-manual clips
  clip list                                    projects: id, title, duration, stage status, clip counts
  clip show <id>                               stages, webcam, warnings, clips table
  clip transcript <id> [--from T] [--to T]     timed transcript text; with --json the Transcript filtered to the range
  clip frame <id> <T> <out.jpg> [--crop webcam]   write the source frame at T (optionally cropped to the webcam rect)
  clip clips set <id> <file.json>              replace all non-manual clips with picks from a JSON array
                                               [{start,end,title,reason?,score?}] (start/end: seconds or time strings)
  clip clips add <id> <start> <end> [title]    add a manual clip
  clip clips rm <id> <clipId>
  clip clips select <id> <clipId,...|all|none>
  clip webcam <id> [--detect | --none | --rect x,y,w,h]
  clip library list                            sounds, stickers and videos shared by every project
  clip library add <file> [--name N] [--mood <mood>]
                                               upload a file (type from its extension: mp3, wav, ogg, m4a, png, jpg,
                                               webp, mp4, mov, webm); --name defaults to the file name;
                                               --mood tags a sound as a music bed (sneaky, sad, chase, epic, funny,
                                               calm) and allows the longer music limits
  clip library rm <file>                       delete an upload; refused while a clip or the defaults use it
  clip library rename <file> <name>
  clip timeline <id> <clipId> <timeline.json>  replace the clip's editor timeline (whole ClipTimeline:
                                               {"items":[...],"teaser":{start,end}|null,"beats":[...]?});
                                               items are zoom, shake, flash, look (with the cold/warm grades),
                                               overlay, sound, music (mood-tagged bed), slowmo and voice;
                                               optional beats set the output order (from clip plan)
  clip autoedit <id> [--clips a,b|all] [--append]
                                               fill the timeline with the AI edit (highlight model when configured,
                                               else heuristics); default: selected clips. --append keeps the existing
                                               items and teaser instead of replacing them
  clip settings <id> [--clips a,b|all] [--layout split|fill|fit|custom] [--custom-json <file>] [--subtitles on|off]
                     [--style <id>] [--caption-y 0..1] [--focus-x 0..1] [--watermarks-json <file> | --no-watermarks]
                     [--intro <file|none>] [--outro <file|none>]
                                               --watermarks-json sets the whole list (max 5, painted in order, under the captions): a JSON array of
                                               {"id":"ab12","kind":"text","x","y" (centre, 1080x1920 px),"rotation":-180..180,"opacity":0..1,"onThumbnail":bool,
                                               "text","font":"Anton|Bangers|Poppins ExtraBold|Poppins SemiBold","size":8..400,"color":"#rrggbb",
                                               "stroke":0..40,"strokeColor":"#rrggbb"} or {...,"kind":"image","file":<uploaded name>,"width":16..2160}
                                               without --clips: project defaults only; all = every clip AND the defaults.
                                               --intro/--outro play a library video before/after the clip; none clears it.
                                               --layout custom starts from the split layout as free elements; --custom-json
                                               sets the whole free-form layout (and --layout custom): {"background":
                                               {"kind":"blur"} | {"kind":"color","color":"#1e1b4b"} | {"kind":"image","file":<uploaded name>},
                                               "game": null | {"src":{x,y,w,h} (source px),"dst":{x,y,w,h} (1080x1920 px)},
                                               "cam": null | {"src","dst","feather":0..300,"radius":0..960,"border":0..40,"borderColor":"#rrggbb"}}
  clip render <id> [--clips a,b|all] [--advanced]
                                               default: selected clips; renders sequentially, prints the output files.
                                               --advanced: Advanced mode on for this run (quality checks; see clip show)
  clip thumbnail <id> [--clips a,b|all] [--time T|auto] [--text "..."] [--no-text] [--title-text]
                     [--style <id>] [--text-y 0..1]
                                               default: selected clips; makes their 1080x1920 cover images,
                                               prints the files. --no-text = no headline, --title-text = use the
                                               clip title, auto = pick the best frame. Styles: ${THUMBNAIL_STYLES.map((style) => style.id).join(", ")}
  clip social <id> [--clips a,b|all] [--language xx]
                                               write the Instagram, TikTok and YouTube Shorts post text (caption/title,
                                               description, hashtags) for clips with the highlight AI and store it on
                                               the clip; default: selected clips. Language: the transcript's, or a code like en, id
  clip plan <id> <clipId>                      Advanced: ask the AI for a story plan (beats and treatments) and
                                               replace the clip's timeline with it (needs Story plan)
  clip review <id> <clipId> [--advanced]       Advanced: plan, render, check and critique the clip until it passes
                                               or the limits are hit (max ${MAX_REVIEW_ROUNDS} rounds); stores clip.review
  clip post <id> <clipId> --to youtube|instagram|tiktok
                                               Advanced: upload the current render of a clip that passed the review
  clip accounts                                Advanced: posting accounts, their state and redirect URIs;
                                               subcommands: config <platform> --client-id ID --client-secret SECRET
                                               [--config-id ID] | connect <platform> | disconnect <platform>
  clip rule add "<complaint>"                  Advanced: turn the QA check a complaint names on or tighten
                                               its threshold, else save it as guidance for plan and review
  clip library mood <file> <mood|none>         Advanced: tag a sound as a music bed; moods: sneaky, sad, chase,
                                               epic, funny, calm. none clears the tag
  clip rm <id>                                 delete the project and its files
  clip version                                 version, platform and where to support the project

Times: seconds (83.5) or MM:SS(.s) / H:MM:SS(.s). --json prints machine-readable JSON on stdout (progress goes to stderr).
Exit codes: 0 ok, 1 failure, 2 usage error.
`;

class UsageError extends Error {
  override name = "UsageError";
}

/** Argument values that fail validation are usage errors, not runtime failures. */
function asUsage<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ValidationError) throw new UsageError(error.message);
    throw error;
  }
}

type FlagKind = "bool" | "value";

interface CommandSpec {
  flags: Record<string, FlagKind>;
  /** Min/max number of positional arguments. */
  args: [min: number, max: number];
  run: (positionals: string[], flags: Record<string, string | true>) => Promise<number | void>;
}

const abort = new AbortController();
let json = false;

function parseArgs(args: string[], spec: CommandSpec): { positionals: string[]; flags: Record<string, string | true> } {
  const flags: Record<string, string | true> = {};
  const positionals: string[] = [];
  const allowed: Record<string, FlagKind> = { ...spec.flags, json: "bool" };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const kind = Object.hasOwn(allowed, name) ? allowed[name] : undefined;
    if (!kind) throw new UsageError(`Unknown flag --${name}`);
    if (kind === "bool") {
      if (eq !== -1) throw new UsageError(`Flag --${name} takes no value`);
      flags[name] = true;
      continue;
    }
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || (eq === -1 && value.startsWith("--")))
      throw new UsageError(`Flag --${name} needs a value`);
    flags[name] = value;
  }
  if (positionals.length < spec.args[0]) throw new UsageError(`Missing argument (expected at least ${spec.args[0]})`);
  if (positionals.length > spec.args[1]) throw new UsageError(`Unexpected argument "${positionals[spec.args[1]]}"`);
  return { positionals, flags };
}

function parseTime(text: string): number {
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const match = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  if (match) {
    const [, h, m, s] = match;
    if (h !== undefined && (Number(m) >= 60 || Number(s) >= 60)) throw new ValidationError(`Invalid time "${text}"`);
    if (Number(s) >= 60) throw new ValidationError(`Invalid time "${text}"`);
    return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s);
  }
  throw new ValidationError(`Invalid time "${text}" (use seconds, MM:SS or H:MM:SS)`);
}

function parseNumber(text: string, flag: string): number {
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value)) throw new UsageError(`${flag} needs a number, got "${text}"`);
  return value;
}

function parseClipCount(text: string): number | null {
  if (text.trim().toLowerCase() === "auto") return null;
  return parseNumber(text, "--clips");
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, col) => Math.max(...rows.map((row) => (row[col] ?? "").length)));
  return rows
    .map((row) => row.map((cell, col) => (col === row.length - 1 ? cell : cell.padEnd(widths[col]!))).join("  "))
    .join("\n");
}

const clock = (clip: { start: number; end: number }) => `${formatClock(clip.start)}-${formatClock(clip.end)}`;

// ---------------------------------------------------------------------------------------------
// Progress on stderr
// ---------------------------------------------------------------------------------------------

const isTty = process.stderr.isTTY;

/** TTY: one updating line. Otherwise a line whenever the label or the 10% bucket changes. */
function createStatusLine() {
  let lastKey = "";
  let dirty = false;
  const clear = () => {
    if (isTty && dirty) process.stderr.write("\r\x1b[2K");
    dirty = false;
  };
  return {
    update(label: string, fraction: number) {
      const text = `${label} ${Math.round(fraction * 100)}%`;
      if (isTty) {
        const width = process.stderr.columns || 100;
        process.stderr.write(`\r\x1b[2K${text.slice(0, width - 1)}`);
        dirty = true;
        return;
      }
      const key = `${label}|${Math.floor(fraction * 10)}`;
      if (key === lastKey) return;
      lastKey = key;
      process.stderr.write(`${text}\n`);
    },
    log(line: string) {
      clear();
      process.stderr.write(`${line}\n`);
    },
    clear,
  };
}

/** Shows pipeline progress for one project (the pipeline runs in this process, so store.subscribe sees every write). */
function trackPipeline(project: Project): () => void {
  const status = createStatusLine();
  const last = new Map<StageId, string>(STAGE_ORDER.map((stage) => [stage, project.stages[stage].status]));
  const unsubscribe = subscribe((p) => {
    if (p.id !== project.id) return;
    for (const stage of STAGE_ORDER) {
      const state = p.stages[stage];
      if (state.status === "done" && last.get(stage) !== "done") {
        status.log(`  ${stage.padEnd(10)} done${state.message ? `  ${state.message}` : ""}`);
      } else if (state.status === "error" && last.get(stage) !== "error") {
        status.log(`  ${stage.padEnd(10)} FAILED  ${state.error ?? ""}`);
      } else if (state.status === "running") {
        status.update(`  ${stage.padEnd(10)} ${state.message ?? ""}`.trimEnd(), state.progress);
      }
      last.set(stage, state.status);
    }
  });
  return () => {
    unsubscribe();
    status.clear();
  };
}

function trackRender(projectId: string, clipId: string): () => void {
  const status = createStatusLine();
  const unsubscribe = subscribe((p) => {
    const clip = p.clips.find((candidate) => candidate.id === clipId);
    if (p.id === projectId && clip?.render.status === "rendering")
      status.update(`  render ${clipId}`, clip.render.progress);
  });
  return () => {
    unsubscribe();
    status.clear();
  };
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

async function pipelineWithProgress(project: Project, opts: PipelineOptions): Promise<Project> {
  const stop = trackPipeline(project);
  try {
    return await runPipeline(project.id, opts, abort.signal);
  } finally {
    stop();
  }
}

function stageSummary(project: Project): string {
  const mark = { pending: ".", running: "~", done: "#", error: "!" } as const;
  return STAGE_ORDER.map((stage) => mark[project.stages[stage].status]).join("");
}

function describeRender(clip: Clip, id: string): string {
  const { status, progress, file, error } = clip.render;
  if (status === "done") return `done ${join(projectPaths(id).clipsDir, file ?? "?")}`;
  if (status === "error") {
    const lines = (error ?? "unknown").trim().split("\n");
    const first = lines[0]!.length > 60 ? `${lines[0]!.slice(0, 59)}…` : lines[0]!;
    return `error: ${first}${lines.length > 1 || first !== lines[0] ? " (…)" : ""}`;
  }
  if (status === "rendering") return `rendering ${Math.round(progress * 100)}%`;
  return status;
}

function showProject(project: Project): void {
  const { source, webcam, defaults } = project;
  const lines = [
    `Project ${project.id}  ${source?.title ?? project.input}`,
    `  input:      ${project.input}`,
    `  source:     ${source ? `${source.width}x${source.height} ${source.fps}fps ${source.duration.toFixed(1)}s (${formatClock(source.duration)})` : "not downloaded"}`,
    `  options:    language ${project.options.language}, clips ${project.options.clipCount ?? "auto"}, ${project.options.minDuration}-${project.options.maxDuration}s`,
    "  stages:",
    ...STAGE_ORDER.map((stage) => {
      const state = project.stages[stage];
      const detail = state.status === "error" ? state.error : state.message;
      const pct = state.status === "running" ? ` ${Math.round(state.progress * 100)}%` : "";
      return `    ${stage.padEnd(10)} ${state.status}${pct}${detail ? `  ${detail}` : ""}`;
    }),
    `  webcam:     ${webcam.source}${webcam.rect ? ` rect ${webcam.rect.x},${webcam.rect.y},${webcam.rect.w},${webcam.rect.h}` : " (no rect)"} confidence ${webcam.confidence}`,
    `  defaults:   layout ${defaults.layout}, subtitles ${defaults.subtitles ? "on" : "off"}, style ${defaults.captionStyle}, captionY ${defaults.captionY}, focusX ${defaults.focusX}`,
    `  highlights: ${project.highlightEngine ?? "-"}`,
  ];
  if (project.warnings.length > 0) lines.push("  warnings:", ...project.warnings.map((warning) => `    - ${warning}`));
  console.log(lines.join("\n"));
  if (project.clips.length === 0) {
    console.log("  clips:      none");
    return;
  }
  console.log("  clips:");
  // QA of the current render only: a cancelled or deleted render can leave an older report behind.
  const qaOf = (clip: Clip) =>
    clip.render.status === "done" && clip.qa?.renderedAt === clip.render.renderedAt ? clip.qa : undefined;
  // The QA and review columns appear once a clip has been checked or reviewed, so projects without Advanced mode
  // print as before.
  const showQa = project.clips.some((clip) => qaOf(clip));
  const showReview = project.clips.some((clip) => currentReview(clip));
  const header = ["ID", "TIME", "LEN", "SCORE", "SEL", "SOURCE", "LAYOUT", "SUBS", "THUMB", "RENDER"];
  const rows = [[...header, ...(showQa ? ["QA"] : []), ...(showReview ? ["REVIEW"] : []), "TITLE"]];
  for (const clip of project.clips) {
    const review = currentReview(clip);
    rows.push([
      clip.id,
      clock(clip),
      `${Math.round(clip.end - clip.start)}s`,
      String(Math.round(clip.score)),
      clip.selected ? "*" : "-",
      clip.source,
      clip.settings.layout,
      clip.settings.subtitles ? clip.settings.captionStyle : "off",
      clip.thumbnail.file ?? "-",
      describeRender(clip, project.id),
      ...(showQa ? [describeQa(qaOf(clip))] : []),
      ...(showReview ? [review ? describeReview(review) : "-"] : []),
      clip.title,
    ]);
  }
  console.log(table(rows).replace(/^/gm, "    "));
  for (const clip of project.clips) {
    if (clip.render.status !== "error") continue;
    console.log(`  render error for clip ${clip.id}:`);
    console.log((clip.render.error ?? "unknown").trim().replace(/^/gm, "    "));
  }
  for (const clip of project.clips) {
    const qa = qaOf(clip);
    if (!qa || qa.passed) continue;
    console.log(`  quality checks for clip ${clip.id}:`);
    for (const fault of qa.faults) console.log(`    - [${fault.check}] ${fault.detail}`);
  }
  const reviewed = project.clips.flatMap((clip) => {
    const review = currentReview(clip);
    return review ? [{ clip, review }] : [];
  });
  for (const { clip, review } of reviewed) printReview(clip, review);
  if (reviewed.length > 0) console.log(`  review limits: ${REVIEW_LIMITS}`);

  const posted = project.clips.filter((clip) => (clip.posts ?? []).length > 0);
  if (posted.length > 0) {
    console.log("  posts (latest per platform):");
    for (const clip of posted) {
      for (const platform of POST_PLATFORMS) {
        const post = latestPost(clip, platform);
        if (!post) continue;
        const extras = [
          post.privacy ? `privacy ${post.privacy}` : "",
          post.url ?? "",
          post.error ? `error: ${post.error}` : "",
          post.renderedAt === clip.render.renderedAt ? "" : "(older render)",
        ].filter(Boolean);
        console.log(`    ${clip.id} ${platform}: ${post.status}${extras.length ? `  ${extras.join("  ")}` : ""}`);
      }
    }
  }
}

function parseClipList(text: string | undefined, project: Project, fallback: "selected" | "none"): string[] {
  if (text === undefined)
    return fallback === "selected" ? project.clips.filter((clip) => clip.selected).map((clip) => clip.id) : [];
  if (text === "all") return project.clips.map((clip) => clip.id);
  return text
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

async function readJsonFile(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`File not found: ${path}`);
  try {
    return await file.json();
  } catch (error) {
    throw new ValidationError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
}

async function readPicks(path: string): Promise<ClipFields[]> {
  const raw = await readJsonFile(path);
  if (!Array.isArray(raw)) throw new ValidationError(`${path} must contain a JSON array of picks`);
  return raw.map((item: unknown, index) => {
    if (typeof item !== "object" || item === null) throw new ValidationError(`pick #${index + 1} must be an object`);
    const pick = item as Record<string, unknown>;
    const time = (key: "start" | "end") => {
      const value = pick[key];
      if (typeof value === "number") return value;
      if (typeof value === "string") return parseTime(value.trim());
      throw new ValidationError(`pick #${index + 1}: ${key} must be a number or a time string`);
    };
    for (const key of ["title", "reason"] as const) {
      if (pick[key] !== undefined && typeof pick[key] !== "string")
        throw new ValidationError(`pick #${index + 1}: ${key} must be a string`);
    }
    if (pick.score !== undefined && typeof pick.score !== "number")
      throw new ValidationError(`pick #${index + 1}: score must be a number`);
    return {
      start: time("start"),
      end: time("end"),
      title: (pick.title as string | undefined) ?? "",
      reason: (pick.reason as string | undefined) ?? "",
      score: pick.score ?? 50,
    };
  });
}

/** Upload content type from the file extension: one per stored ext, with .jpeg as an extra spelling of .jpg. */
const UPLOAD_TYPES: Record<string, string> = {};
for (const [contentType, type] of Object.entries(LIBRARY_TYPES)) UPLOAD_TYPES[type.ext] ??= contentType;
UPLOAD_TYPES[".jpeg"] = "image/jpeg";

function describeTimelineItem(item: TimelineItem): string {
  switch (item.kind) {
    case "zoom":
      return `zoom ${item.scale}x at ${item.x},${item.y} (${item.ease})`;
    case "shake":
      return `shake ${item.intensity}`;
    case "flash":
      return `flash ${item.color}`;
    case "look":
      return `look ${item.look}`;
    case "overlay":
      return `overlay ${item.element.kind === "text" ? item.element.text : item.element.file} (${item.animation})`;
    case "sound":
      return `sound ${item.file} volume ${item.volume}`;
    case "music":
      return `music ${item.file} volume ${item.volume}`;
    case "slowmo":
      return `slowmo ${item.rate}x`;
    case "voice":
      return `voice ${item.preset}`;
  }
}

/** The review verdict only describes the current render; an older one is stale and not shown. */
function currentReview(clip: Clip): ClipReview | undefined {
  return clip.render.status === "done" && clip.review?.renderedAt === clip.render.renderedAt ? clip.review : undefined;
}

function describeReview(review: ClipReview): string {
  if (review.status === "passed") return "passed";
  return `${review.faults.length} fault${review.faults.length === 1 ? "" : "s"}`;
}

function latestPost(clip: Clip, platform: PostPlatform): ClipPost | undefined {
  return (clip.posts ?? []).filter((post) => post.platform === platform).at(-1);
}

function printReviewFault(fault: ReviewFault): void {
  const time = fault.time === null ? "" : ` ${formatClock(fault.time)}`;
  console.log(`    - [${fault.critic}]${time} ${fault.detail}`);
}

function printReview(clip: Clip, review: ClipReview): void {
  console.log(
    `  review ${clip.id}: ${review.status} after ${review.rounds} round(s), ${review.modelCalls} model call(s)`,
  );
  for (const fault of review.faults) printReviewFault(fault);
  const notes = review.unfixable ?? [];
  if (notes.length > 0) {
    // Informational only: no edit lever can fix these, so they were never sent back to the planner.
    console.log("  notes (not fixable by the edit):");
    for (const note of notes) printReviewFault(note);
  }
}

interface AccountsPayload {
  accounts: Record<PostPlatform, AccountStatus>;
  redirectUris: Record<PostPlatform, string>;
}

function accountsPayload(): AccountsPayload {
  const redirectUris = {} as Record<PostPlatform, string>;
  for (const platform of POST_PLATFORMS) redirectUris[platform] = redirectUriFor(platform, PORT);
  return { accounts: accountStatus(), redirectUris };
}

function printAccounts(): void {
  const { accounts, redirectUris } = accountsPayload();
  const rows = [["PLATFORM", "CONNECTED", "ACCOUNT", "CONFIGURED", "REDIRECT URI"]];
  for (const platform of POST_PLATFORMS) {
    const status = accounts[platform];
    rows.push([
      platform,
      status.connected ? "yes" : "no",
      status.name ?? "-",
      status.configured ? "yes" : "no",
      redirectUris[platform],
    ]);
  }
  console.log(table(rows));
}

/**
 * Starts `clip accounts connect`: a temporary local listener on the same port the redirect URI names, so the browser
 * lands on a page instead of a refused connection. With the web app already running, its own Settings > Advanced
 * does the same job; the bind fails and the message points there.
 */
async function connectAccount(platform: PostPlatform): Promise<number> {
  const label = PLATFORM_LABELS[platform];
  if (!accountStatus()[platform].configured) {
    throw new Error(
      `${label} has no client config yet: clip accounts config ${platform} --client-id ID --client-secret SECRET`,
    );
  }
  const redirectUri = redirectUriFor(platform, PORT);
  const { url } = startConnect(platform, redirectUri);
  console.log(`Open this URL in a browser to connect ${label}:\n\n  ${url}\n`);
  console.error(`Waiting for the redirect to ${redirectUri} (up to 5 minutes)...`);
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean; message: string }>();
  let server: Bun.Server<undefined>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: PORT,
      async fetch(req) {
        const requestUrl = new URL(req.url);
        if (requestUrl.pathname !== `/api/accounts/${platform}/callback`) {
          return new Response("Not found", { status: 404 });
        }
        try {
          await finishConnect(platform, requestUrl.searchParams, redirectUri);
          resolve({ ok: true, message: `Connected to ${label}. You can close this tab.` });
          return new Response(`Connected to ${label}. You can close this tab.`);
        } catch (error) {
          resolve({ ok: false, message: errorMessage(error) });
          return new Response(`Connection failed: ${errorMessage(error)}`, { status: 400 });
        }
      },
    });
  } catch {
    throw new Error(
      `Port ${PORT} is already in use. Connect ${label} from the web app (Settings > Advanced), or stop the server and run this command again. Redirect URI: ${redirectUri}`,
    );
  }
  const timer = setTimeout(() => resolve({ ok: false, message: "Timed out after 5 minutes." }), 5 * 60_000);
  let outcome: { ok: boolean; message: string };
  try {
    outcome = await promise;
  } finally {
    clearTimeout(timer);
    await server.stop(true);
  }
  if (json) print({ platform, connected: outcome.ok, message: outcome.message });
  else console.log(outcome.message);
  return outcome.ok ? 0 : 1;
}

const COMMANDS: Record<string, CommandSpec> = {
  doctor: {
    flags: {},
    args: [0, 0],
    async run() {
      const deps = await checkDeps();
      if (json) print(deps);
      else {
        console.log(
          table(
            deps.map((dep) => [
              dep.ok ? "OK" : "MISSING",
              dep.name,
              dep.detail + (dep.fix ? `  (fix: ${dep.fix})` : ""),
            ]),
          ),
        );
      }
      return deps.every((dep) => dep.ok) ? 0 : 1;
    },
  },

  setup: {
    flags: {},
    args: [0, 0],
    async run() {
      return runSetup();
    },
  },

  serve: {
    flags: { port: "value" },
    args: [0, 0],
    async run(_, flags) {
      const port = typeof flags.port === "string" ? parseNumber(flags.port, "--port") : PORT;
      // Imported lazily: the HTML bundle and server code are not needed by any other command.
      const { startServer } = await import("./server/index");
      await startServer(port);
      return -1;
    },
  },

  new: {
    flags: { lang: "value", clips: "value", min: "value", max: "value", "no-highlights": "bool", advanced: "bool" },
    args: [1, Infinity],
    async run(inputs, flags) {
      const raw: Record<string, unknown> = {};
      if (typeof flags.lang === "string") raw.language = flags.lang;
      if (typeof flags.clips === "string") raw.clipCount = parseClipCount(flags.clips);
      if (typeof flags.min === "string") raw.minDuration = parseNumber(flags.min, "--min");
      if (typeof flags.max === "string") raw.maxDuration = parseNumber(flags.max, "--max");
      const options = asUsage(() => parseOptions(raw));

      const results: Project[] = [];
      let failures = 0;
      for (const input of inputs) {
        let project = await createProject(input, options);
        console.error(`Project ${project.id}: ${project.input}`);
        try {
          project = await pipelineWithProgress(project, {
            skipHighlights: flags["no-highlights"] === true,
            advanced: flags.advanced === true,
          });
        } catch (error) {
          if (abort.signal.aborted) throw error;
          failures++;
          console.error(`Project ${project.id} failed: ${errorMessage(error)}`);
          project = await getProject(project.id);
        }
        results.push(project);
        if (!json) {
          console.log(project.id);
        }
      }
      if (json) print(results);
      return failures > 0 ? 1 : 0;
    },
  },

  rerun: {
    flags: {
      from: "value",
      clips: "value",
      min: "value",
      max: "value",
      "no-highlights": "bool",
      advanced: "bool",
    },
    args: [1, 1],
    async run([id], flags) {
      const from = flags.from as StageId | undefined;
      if (from !== undefined && !STAGE_ORDER.includes(from))
        throw new UsageError(`--from must be one of ${STAGE_ORDER.join(", ")}`);
      let project = await getProject(id!);
      const raw: Record<string, unknown> = {};
      if (typeof flags.clips === "string") raw.clipCount = parseClipCount(flags.clips);
      if (typeof flags.min === "string") raw.minDuration = parseNumber(flags.min, "--min");
      if (typeof flags.max === "string") raw.maxDuration = parseNumber(flags.max, "--max");
      const options = asUsage(() => parseOptions(raw, project.options));
      await updateProject(project.id, (p) => {
        p.options = options;
      });
      project = await pipelineWithProgress(project, {
        from,
        skipHighlights: flags["no-highlights"] === true,
        advanced: flags.advanced === true,
      });
      if (json) return print(project);
      console.log(`${project.id}  ${stageSummary(project)}  ${project.clips.length} clips`);
    },
  },

  list: {
    flags: {},
    args: [0, 0],
    async run() {
      const projects = await listProjects();
      if (json) return print(projects);
      if (projects.length === 0) {
        console.log("No projects yet. Create one with: clip new <url|file>");
        return;
      }
      const rows = [["ID", "DURATION", "STAGES", "TARGET", "CLIPS", "SELECTED", "RENDERED", "TITLE"]];
      for (const project of projects) {
        rows.push([
          project.id,
          project.source ? formatClock(project.source.duration) : "-",
          stageSummary(project),
          project.options.clipCount === null ? "auto" : String(project.options.clipCount),
          String(project.clips.length),
          String(project.clips.filter((clip) => clip.selected).length),
          String(project.clips.filter((clip) => clip.render.status === "done").length),
          project.source?.title ?? project.input,
        ]);
      }
      console.log(table(rows));
      console.log(`stages: ${STAGE_ORDER.join(" ")}  (# done, ~ running, . pending, ! error)`);
    },
  },

  show: {
    flags: {},
    args: [1, 1],
    async run([id]) {
      const project = await getProject(id!);
      if (json) print(project);
      else showProject(project);
    },
  },

  transcript: {
    flags: { from: "value", to: "value" },
    args: [1, 1],
    async run([id], flags) {
      const project = await getProject(id!);
      const paths = projectPaths(project.id);
      const transcriptFile = Bun.file(paths.transcript);
      if (!(await transcriptFile.exists())) throw new Error("The transcript is not ready yet");
      const transcript = (await transcriptFile.json()) as Transcript;
      const from = typeof flags.from === "string" ? asUsage(() => parseTime(flags.from as string)) : undefined;
      const to = typeof flags.to === "string" ? asUsage(() => parseTime(flags.to as string)) : undefined;
      const ranged = from !== undefined || to !== undefined;
      const range = { from: from ?? 0, to: to ?? Number.POSITIVE_INFINITY };
      if (json) {
        print({
          ...transcript,
          segments: transcript.segments.filter(
            (segment) => !ranged || (segment.end > range.from && segment.start < range.to),
          ),
        });
        return;
      }
      const loudnessFile = Bun.file(paths.loudness);
      const loudness = (await loudnessFile.exists()) ? ((await loudnessFile.json()) as LoudnessEnvelope) : null;
      console.log(formatTranscript(transcript, loudness, ranged ? range : undefined));
    },
  },

  frame: {
    flags: { crop: "value" },
    args: [3, 3],
    async run([id, time, out], flags) {
      if (flags.crop !== undefined && flags.crop !== "webcam") throw new UsageError(`--crop only supports "webcam"`);
      const t = asUsage(() => parseTime(time!));
      const project = await getProject(id!);
      if (!project.source) throw new Error("The source video is not downloaded yet");
      if (t > project.source.duration)
        throw new ValidationError(`T ${t}s is beyond the source duration ${project.source.duration.toFixed(1)}s`);
      const at = clampFrameTime(t, project.source.duration);
      const { source } = projectPaths(project.id);
      if (flags.crop === "webcam") {
        const rect = project.webcam.rect;
        if (!rect) throw new Error("This project has no webcam rect (see: clip webcam <id> --rect x,y,w,h)");
        await run(BIN.ffmpeg, [
          "-v",
          "error",
          "-y",
          "-nostdin",
          "-ss",
          at.toFixed(3),
          "-i",
          source,
          "-frames:v",
          "1",
          "-vf",
          `crop=${rect.w}:${rect.h}:${rect.x}:${rect.y}`,
          "-q:v",
          "3",
          out!,
        ]);
      } else {
        await Bun.write(out!, await grabJpeg(source, at, project.source.width));
      }
      if (json) print({ file: out });
      else console.log(out);
    },
  },

  "clips set": {
    flags: {},
    args: [2, 2],
    async run([id, path]) {
      const picks = await readPicks(path!);
      let removed: Clip[] = [];
      const project = await updateProject(id!, (p) => {
        removed = replaceGeneratedClips(p, picks, "agent");
      });
      await removeOutputs(
        project.id,
        removed.flatMap((clip) => [clip.render.file, clip.thumbnail.file]),
      );
      if (json) return print(project);
      console.log(`Set ${picks.length} clip(s) (replaced ${removed.length}):`);
      for (const clip of project.clips.filter((candidate) => candidate.source === "agent")) {
        console.log(`  ${clip.id}  ${clock(clip)}  ${clip.title}`);
      }
    },
  },

  "clips add": {
    flags: {},
    args: [3, 4],
    async run([id, start, end, title]) {
      const from = asUsage(() => parseTime(start!));
      const to = asUsage(() => parseTime(end!));
      const before = new Set((await getProject(id!)).clips.map((clip) => clip.id));
      const project = await addClip(id!, from, to, title);
      if (json) return print(project);
      const clip = project.clips.find((candidate) => !before.has(candidate.id));
      console.log(`Added clip ${clip?.id}  ${clip ? clock(clip) : ""}  ${clip?.title ?? ""}`);
    },
  },

  "clips rm": {
    flags: {},
    args: [2, 2],
    async run([id, clipId]) {
      const project = await removeClip(id!, clipId!);
      if (json) print(project);
      else console.log(`Removed clip ${clipId}`);
    },
  },

  "clips select": {
    flags: {},
    args: [2, 2],
    async run([id, which]) {
      const target =
        which === "all" || which === "none"
          ? which
          : which!
              .split(",")
              .map((clipId) => clipId.trim())
              .filter(Boolean);
      if (Array.isArray(target) && target.length === 0) throw new UsageError("Give clip ids, all or none");
      const project = await selectClips(id!, target);
      if (json) return print(project);
      const selected = project.clips.filter((clip) => clip.selected).map((clip) => clip.id);
      console.log(`Selected ${selected.length}/${project.clips.length}: ${selected.join(",") || "-"}`);
    },
  },

  webcam: {
    flags: { detect: "bool", none: "bool", rect: "value" },
    args: [1, 1],
    async run([id], flags) {
      const chosen = ["detect", "none", "rect"].filter((flag) => flags[flag] !== undefined);
      if (chosen.length > 1) throw new UsageError("Use only one of --detect, --none, --rect");
      let project = await getProject(id!);
      if (flags.detect) {
        project = await pipelineWithProgress(project, { from: "webcam" });
      } else if (flags.none) {
        project = await patchProject(project.id, { webcam: { rect: null } });
      } else if (typeof flags.rect === "string") {
        const parts = flags.rect.split(",").map((part) => parseNumber(part, "--rect"));
        if (parts.length !== 4) throw new UsageError("--rect needs x,y,w,h");
        const [x, y, w, h] = parts;
        const rect = asUsage(() => parseRect({ x, y, w, h }, project.source));
        project = await patchProject(project.id, { webcam: { rect } });
      }
      if (json) return print(project.webcam);
      const { webcam } = project;
      console.log(
        `webcam: ${webcam.source}${webcam.rect ? ` rect ${webcam.rect.x},${webcam.rect.y},${webcam.rect.w},${webcam.rect.h}` : " (no rect)"} confidence ${webcam.confidence}`,
      );
    },
  },

  settings: {
    flags: {
      clips: "value",
      layout: "value",
      "custom-json": "value",
      subtitles: "value",
      style: "value",
      "caption-y": "value",
      "focus-x": "value",
      "watermarks-json": "value",
      "no-watermarks": "bool",
      intro: "value",
      outro: "value",
    },
    args: [1, 1],
    async run([id], flags) {
      const raw: Record<string, unknown> = {};
      if (typeof flags.layout === "string") raw.layout = flags.layout;
      if (typeof flags["custom-json"] === "string") {
        raw.custom = await readJsonFile(flags["custom-json"]);
        // A layout without effect is never what the caller wants.
        raw.layout ??= "custom";
      }
      if (typeof flags.style === "string") raw.captionStyle = flags.style;
      if (typeof flags["caption-y"] === "string") raw.captionY = parseNumber(flags["caption-y"], "--caption-y");
      if (typeof flags["focus-x"] === "string") raw.focusX = parseNumber(flags["focus-x"], "--focus-x");
      if (typeof flags.subtitles === "string") {
        if (flags.subtitles !== "on" && flags.subtitles !== "off") throw new UsageError("--subtitles needs on or off");
        raw.subtitles = flags.subtitles === "on";
      }
      if (typeof flags["watermarks-json"] === "string") {
        if (flags["no-watermarks"]) throw new UsageError("--watermarks-json and --no-watermarks exclude each other");
        raw.watermarks = await readJsonFile(flags["watermarks-json"]);
      } else if (flags["no-watermarks"]) {
        raw.watermarks = [];
      }
      for (const key of ["intro", "outro"] as const) {
        const value = flags[key];
        if (typeof value === "string") raw[key] = value === "none" ? null : value;
      }
      const patch = asUsage(() => parseSettingsPatch(raw));
      let project = await getProject(id!);
      if (Object.keys(patch).length > 0) {
        const target =
          typeof flags.clips === "string"
            ? flags.clips === "all"
              ? "all"
              : parseClipList(flags.clips, project, "none")
            : null;
        project = await updateSettings(project.id, patch, target);
      } else if (flags.clips !== undefined) {
        throw new UsageError("--clips needs at least one setting to change");
      }
      if (json)
        return print({
          defaults: project.defaults,
          clips: project.clips.map((clip) => ({ id: clip.id, settings: clip.settings })),
        });
      const line = (label: string, s: Project["defaults"]) => {
        const layout =
          s.layout === "custom" && s.custom
            ? `custom (${s.custom.background.kind} background${s.custom.game ? ", game" : ""}${s.custom.cam ? ", cam" : ""})`
            : s.layout;
        return `${label} layout ${layout}, subtitles ${s.subtitles ? "on" : "off"}, style ${s.captionStyle}, captionY ${s.captionY}, focusX ${s.focusX}, watermarks ${s.watermarks.length}, intro ${s.intro ?? "-"}, outro ${s.outro ?? "-"}`;
      };
      console.log(line("defaults:", project.defaults));
      for (const clip of project.clips) console.log(line(`${clip.id}:`.padEnd(9), clip.settings));
    },
  },

  "library list": {
    flags: {},
    args: [0, 0],
    async run() {
      const items = await listLibrary();
      if (json) return print(items);
      if (items.length === 0) {
        console.log("The library is empty. Add a file with: clip library add <file>");
        return;
      }
      const rows = [["FILE", "KIND", "DURATION", "SIZE", "NAME"]];
      for (const item of items) {
        rows.push([
          item.file,
          item.kind,
          item.duration === null ? "-" : `${item.duration.toFixed(1)}s`,
          item.width === null ? "-" : `${item.width}x${item.height}`,
          item.name,
        ]);
      }
      console.log(table(rows));
    },
  },

  "library add": {
    flags: { name: "value", mood: "value" },
    args: [1, 1],
    async run([path], flags) {
      const file = Bun.file(path!);
      if (!(await file.exists())) throw new Error(`File not found: ${path}`);
      const ext = extname(path!).toLowerCase();
      const contentType = UPLOAD_TYPES[ext];
      if (!contentType) {
        throw new UsageError(
          `Cannot tell the content type of ${path} (supported extensions: ${Object.keys(UPLOAD_TYPES).join(", ")})`,
        );
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fallback = basename(path!, ext).slice(0, LIBRARY_LIMITS.nameLength);
      const item = await addLibraryItem(
        bytes,
        contentType,
        typeof flags.name === "string" ? flags.name : fallback,
        typeof flags.mood === "string" ? flags.mood : undefined,
      );
      if (json) return print(item);
      console.log(`${item.file}  ${item.kind}  ${item.name}${item.mood ? `  ${item.mood}` : ""}`);
    },
  },

  "library rm": {
    flags: {},
    args: [1, 1],
    async run([file]) {
      await removeLibraryItem(file!);
      if (json) print({ deleted: file });
      else console.log(`Removed ${file}`);
    },
  },

  "library rename": {
    flags: {},
    args: [2, 2],
    async run([file, name]) {
      const item = await renameLibraryItem(file!, name!);
      if (json) return print(item);
      console.log(`${item.file}  ${item.name}`);
    },
  },

  "library mood": {
    flags: {},
    args: [2, 2],
    async run([file, mood]) {
      requireAdvanced("Music moods");
      const item = await setLibraryMood(file!, mood === "none" ? null : mood);
      if (json) return print(item);
      console.log(`${item.file}  ${item.mood ?? "no mood"}  ${item.name}`);
    },
  },

  timeline: {
    flags: {},
    args: [3, 3],
    async run([id, clipId, path]) {
      const raw = await readJsonFile(path!);
      const timeline = asUsage(() => parseTimeline(raw));
      const project = await patchClip(id!, clipId!, { timeline });
      const clip = project.clips.find((candidate) => candidate.id === clipId);
      if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
      if (json) return print(clip.timeline);
      const teaser = clip.timeline.teaser;
      console.log(
        `Clip ${clip.id}: ${clip.timeline.items.length} item(s), teaser ${teaser ? `${teaser.start}s-${teaser.end}s` : "none"}`,
      );
      for (const item of clip.timeline.items) {
        console.log(
          `  ${item.id.padEnd(12)} ${formatClock(item.start)}-${formatClock(item.end)}  ${describeTimelineItem(item)}`,
        );
      }
    },
  },

  autoedit: {
    flags: { clips: "value", append: "bool" },
    args: [1, 1],
    async run([id], flags) {
      let project = await getProject(id!);
      const clipIds = parseClipList(typeof flags.clips === "string" ? flags.clips : undefined, project, "selected");
      if (clipIds.length === 0) throw new Error("No clips to edit: select some (clip clips select) or pass --clips");
      for (const clipId of clipIds) {
        if (!project.clips.some((clip) => clip.id === clipId)) throw new NotFoundError(`Clip not found: ${clipId}`);
      }
      const replace = flags.append !== true;
      const summary: { clipId: string; items: number; teaser: boolean }[] = [];
      for (const clipId of clipIds) {
        if (!json) process.stderr.write(`Editing clip ${clipId}...\n`);
        project = await generateEdit(project.id, clipId, { replace }, abort.signal);
        const clip = project.clips.find((candidate) => candidate.id === clipId);
        if (!clip) throw new Error(`The timeline of clip ${clipId} was not stored: the clip was removed`);
        summary.push({ clipId, items: clip.timeline.items.length, teaser: clip.timeline.teaser !== null });
      }
      if (json) return print(summary);
      for (const entry of summary) {
        console.log(`${entry.clipId}: ${entry.items} item(s)${entry.teaser ? ", teaser" : ""}`);
      }
    },
  },

  plan: {
    flags: {},
    args: [2, 2],
    async run([id, clipId]) {
      if (!json) process.stderr.write(`Planning clip ${clipId}...\n`);
      const { project, modelCalls } = await planClip(id!, clipId!, { signal: abort.signal });
      const clip = project.clips.find((candidate) => candidate.id === clipId);
      if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
      if (json) return print(project);
      console.log(
        `Planned clip ${clip.id}: ${clip.timeline.beats?.length ?? 0} beat(s), ${clip.timeline.items.length} item(s) in ${modelCalls} model call(s)`,
      );
      for (const item of clip.timeline.items) {
        console.log(
          `  ${item.id.padEnd(12)} ${formatClock(item.start)}-${formatClock(item.end)}  ${describeTimelineItem(item)}`,
        );
      }
    },
  },

  review: {
    flags: { advanced: "bool" },
    args: [2, 2],
    async run([id, clipId], flags) {
      if (!json) process.stderr.write(`Reviewing clip ${clipId} (plan, render, critics; may take a while)...\n`);
      const project = await reviewClip(id!, clipId!, { advanced: flags.advanced === true, signal: abort.signal });
      if (json) return print(project);
      const clip = project.clips.find((candidate) => candidate.id === clipId);
      if (!clip?.review) throw new Error(`The review of clip ${clipId} was not stored: the clip was removed`);
      printReview(clip, clip.review);
      console.log(`  review limits: ${REVIEW_LIMITS}`);
    },
  },

  post: {
    flags: { to: "value" },
    args: [2, 2],
    async run([id, clipId], flags) {
      requireAdvanced("Posting");
      const platform = platformArg(typeof flags.to === "string" ? flags.to : undefined);
      if (!json) process.stderr.write(`Uploading clip ${clipId} to ${PLATFORM_LABELS[platform]}...\n`);
      const project = await postClip(id!, clipId!, platform, abort.signal);
      const clip = project.clips.find((candidate) => candidate.id === clipId);
      const post = clip ? latestPost(clip, platform) : undefined;
      if (json) return print({ clip: clipId, platform, post: post ?? null });
      if (!post) throw new Error(`The upload of clip ${clipId} was not recorded: the clip was removed`);
      const extras = [post.privacy ? `privacy ${post.privacy}` : "", post.url ?? "", post.error ?? ""].filter(Boolean);
      console.log(`${clipId} ${platform}: ${post.status}${extras.length ? `  ${extras.join("  ")}` : ""}`);
      return post.status === "error" ? 1 : 0;
    },
  },

  accounts: {
    flags: { "client-id": "value", "client-secret": "value", "config-id": "value" },
    args: [0, 2],
    async run([action, platformText], flags) {
      requireAdvanced("Posting accounts");
      if (action === undefined) {
        if (json) return print(accountsPayload());
        printAccounts();
        return;
      }
      if (action === "connect") return connectAccount(platformArg(platformText));
      if (action === "disconnect") {
        await disconnect(platformArg(platformText));
      } else if (action === "config") {
        const platform = platformArg(platformText);
        if (typeof flags["client-id"] !== "string" || typeof flags["client-secret"] !== "string") {
          throw new UsageError(
            "config needs --client-id and --client-secret (pass empty strings to remove the saved client)",
          );
        }
        await saveClientConfig(platform, {
          clientId: flags["client-id"],
          clientSecret: flags["client-secret"],
          ...(typeof flags["config-id"] === "string" ? { configId: flags["config-id"] } : {}),
        });
      } else {
        throw new UsageError(`Unknown accounts subcommand "${action}" (config, connect, disconnect)`);
      }
      if (json) return print(accountsPayload());
      printAccounts();
    },
  },

  "rule add": {
    flags: {},
    args: [1, 1],
    async run([complaint]) {
      const result = await addRule(complaint!, abort.signal);
      if (json) return print(result);
      if (result.kind === "check") {
        console.log(`QA check ${result.check}: ${result.change}  ${result.detail}`);
      } else {
        console.log(`Note saved: ${result.line}`);
      }
    },
  },

  render: {
    flags: { clips: "value", advanced: "bool" },
    args: [1, 1],
    async run([id], flags) {
      let project = await getProject(id!);
      const clipIds = parseClipList(typeof flags.clips === "string" ? flags.clips : undefined, project, "selected");
      if (clipIds.length === 0) throw new Error("No clips to render: select some (clip clips select) or pass --clips");
      for (const clipId of clipIds) {
        if (!project.clips.some((clip) => clip.id === clipId)) throw new NotFoundError(`Clip not found: ${clipId}`);
      }
      const outputs: { clipId: string; file: string }[] = [];
      let failures = 0;
      for (const clipId of clipIds) {
        const stop = trackRender(project.id, clipId);
        try {
          project = await renderProjectClip(project.id, clipId, abort.signal, { advanced: flags.advanced === true });
          const file = project.clips.find((clip) => clip.id === clipId)?.render.file ?? "";
          outputs.push({ clipId, file: join(projectPaths(project.id).clipsDir, file) });
        } catch (error) {
          if (abort.signal.aborted) throw error;
          failures++;
          console.error(`Clip ${clipId} failed: ${errorMessage(error)}`);
        } finally {
          stop();
        }
      }
      if (json) print(outputs);
      else for (const output of outputs) console.log(output.file);
      return failures > 0 ? 1 : 0;
    },
  },

  thumbnail: {
    flags: {
      clips: "value",
      time: "value",
      text: "value",
      "no-text": "bool",
      "title-text": "bool",
      style: "value",
      "text-y": "value",
    },
    args: [1, 1],
    async run([id], flags) {
      const headline = ["text", "no-text", "title-text"].filter((flag) => flags[flag] !== undefined);
      if (headline.length > 1) throw new UsageError("Use only one of --text, --no-text, --title-text");
      const raw: Record<string, unknown> = {};
      if (typeof flags.text === "string") raw.text = flags.text;
      if (flags["no-text"] === true) raw.text = "";
      if (flags["title-text"] === true) raw.text = null;
      if (typeof flags.style === "string") raw.style = flags.style;
      if (typeof flags["text-y"] === "string") raw.textY = parseNumber(flags["text-y"], "--text-y");
      if (typeof flags.time === "string") {
        raw.time = flags.time === "auto" ? null : asUsage(() => parseTime(flags.time as string));
      }
      const patch = asUsage(() => parseThumbnailPatch(raw));
      let project = await getProject(id!);
      const clipIds = parseClipList(typeof flags.clips === "string" ? flags.clips : undefined, project, "selected");
      if (clipIds.length === 0)
        throw new Error("No clips to make covers for: select some (clip clips select) or pass --clips");
      for (const clipId of clipIds) {
        if (!project.clips.some((clip) => clip.id === clipId)) throw new NotFoundError(`Clip not found: ${clipId}`);
      }
      const { clipsDir } = projectPaths(project.id);
      const outputs: { clipId: string; file: string; time: number }[] = [];
      for (const clipId of clipIds) {
        if (Object.keys(patch).length > 0) project = await patchClip(project.id, clipId, { thumbnail: patch });
        project = await generateThumbnail(project.id, clipId, abort.signal);
        const clip = project.clips.find((candidate) => candidate.id === clipId);
        if (!clip?.thumbnail.file)
          throw new Error(`The cover of clip ${clipId} was not generated: the clip changed while it was made`);
        outputs.push({ clipId, file: join(clipsDir, clip.thumbnail.file), time: clip.thumbnail.usedTime ?? 0 });
      }
      if (json) print(outputs);
      else for (const output of outputs) console.log(output.file);
    },
  },

  social: {
    flags: { clips: "value", language: "value" },
    args: [1, 1],
    async run([id], flags) {
      let project = await getProject(id!);
      const clipIds = parseClipList(typeof flags.clips === "string" ? flags.clips : undefined, project, "selected");
      if (clipIds.length === 0)
        throw new Error("No clips to write post text for: select some (clip clips select) or pass --clips");
      for (const clipId of clipIds) {
        if (!project.clips.some((clip) => clip.id === clipId)) throw new NotFoundError(`Clip not found: ${clipId}`);
      }
      const language = typeof flags.language === "string" ? flags.language : undefined;
      asUsage(() => resolveLanguage(language, null));
      const results: { clipId: string; title: string; social: ClipSocial }[] = [];
      for (const clipId of clipIds) {
        if (!json) process.stderr.write(`Writing post text for clip ${clipId}...\n`);
        project = await generateSocial(project.id, clipId, { language }, abort.signal);
        const clip = project.clips.find((candidate) => candidate.id === clipId);
        if (!clip?.social) throw new Error(`The post text of clip ${clipId} was not stored: the clip was removed`);
        results.push({ clipId, title: clip.title, social: clip.social });
      }
      if (json) return print(results);
      for (const { clipId, title, social } of results) {
        console.log(`=== Clip ${clipId}: ${title} (${social.language}) ===\n`);
        console.log(`--- Instagram ---\n${postText(social.instagram)}\n`);
        console.log(`--- TikTok ---\n${postText(social.tiktok)}\n`);
        console.log(
          `--- YouTube Shorts ---\nTitle: ${social.youtube.title}\n\n${youtubeDescriptionText(social.youtube)}\n`,
        );
      }
    },
  },

  rm: {
    flags: {},
    args: [1, 1],
    async run([id]) {
      await deleteProject(id!);
      forgetThumbnailCandidates(id!);
      if (json) print({ deleted: id });
      else console.log(`Deleted project ${id}`);
    },
  },

  version: {
    flags: {},
    args: [0, 0],
    async run() {
      if (json) return print({ version: VERSION, platform: PLATFORM, sponsor: SPONSOR_URL, donate: DONATE_URL });
      console.log(`gaming-clip ${VERSION}`);
      console.log(`platform:  ${PLATFORM ?? `${process.platform}-${process.arch} (no tool downloads)`}`);
      console.log(`Support development: ${SPONSOR_URL} (GitHub Sponsors) or ${DONATE_URL} (tip in IDR)`);
    },
  },
};

/** Command groups: `clip <group> <subcommand>`; the subcommand names are only used in error messages. */
const GROUPS: Record<string, string[]> = {
  clips: ["set", "add", "rm", "select"],
  library: ["list", "add", "rm", "rename", "mood"],
  rule: ["add"],
};

async function main(argv: string[]): Promise<number> {
  const [first, second, ...rest] = argv;
  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    if (first === undefined) throw new UsageError("Missing command");
    process.stdout.write(USAGE);
    return 0;
  }
  const group = Object.hasOwn(GROUPS, first) ? first : undefined;
  const name = group ? `${group} ${second ?? ""}` : first;
  const spec = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!spec) {
    throw new UsageError(
      group
        ? `Unknown ${group} subcommand "${second ?? ""}" (${GROUPS[group]!.join(", ")})`
        : `Unknown command "${first}"`,
    );
  }
  const { positionals, flags } = parseArgs(
    group ? rest : [second, ...rest].filter((arg): arg is string => arg !== undefined),
    spec,
  );
  json = flags.json === true;
  return (await spec.run(positionals, flags)) ?? 0;
}

process.on("SIGINT", () => {
  if (abort.signal.aborted) process.exit(130);
  abort.abort(new Error("Interrupted"));
});

try {
  const code = await main(Bun.argv.slice(2));
  // serve returns -1: keep the process alive for the HTTP server.
  if (code >= 0) process.exitCode = code;
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`error: ${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
  } else if (abort.signal.aborted) {
    console.error("Interrupted");
    process.exitCode = 130;
  } else {
    console.error(`error: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
