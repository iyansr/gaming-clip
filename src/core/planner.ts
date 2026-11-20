/**
 * Story planner (Advanced mode, "story plan" feature): reads a clip as a story and writes it as beats before anything
 * renders. Each beat is a source range with one feeling and one treatment; a compiler turns the treatments into ordinary
 * timeline items, so the editor still shows and changes them. The model plans, this file validates its answer: ranges
 * are clamped to the clip, overlaps are cut away, and every closed list is checked in code.
 *
 * Treatments and what they compile to (all times are source seconds, inside the beat):
 * - none: nothing.
 * - rewind: a rewind transition INTO the next beat in play order: a white flash of 0.35 s and a black-and-white look
 *   over its first 0.8 s. A real reversed replay would need the same source range twice, but beats never overlap.
 * - shake: shake (0.7) for 0.6 s at the strongest impact in the beat, or at its end.
 * - punch_in: punch zoom (1.6x on the face) for 0.8 s, placed like the shake.
 * - push_in: slow zoom (1.3x) over the whole beat.
 * - slowmo: half speed for 1.2 s, placed like the shake.
 * - cold_grade / warm_grade: that look over the whole beat.
 * - flash: white flash of 0.3 s at the strongest impact, or at the start of the beat.
 * - music: a music bed of the chosen mood over the whole beat (consecutive beats with the same bed play through).
 * - banner: the banner text as an overlay over the first 2.2 s of the beat.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CAPTION_FONTS } from "../shared/captions";
import { BEAT_LIMITS, MUSIC_ITEM_MAX } from "../shared/effects";
import {
  BEAT_FEELINGS,
  BEAT_ROLES,
  BEAT_TREATMENTS,
  MUSIC_MOODS,
  OUTPUT_SIZE,
  type Beat,
  type LibraryItem,
  type MusicMood,
  type Project,
  type ReviewFault,
  type SourceEvents,
  type TextWatermark,
  type TimelineItem,
  type Transcript,
  type Word,
} from "../shared/types";
import { impactLabel, loadOrAnalyzeEvents } from "./analyze";
import { projectPaths } from "./config";
import { grabJpeg } from "./frames";
import { listLibrary } from "./library";
import {
  chatJson,
  LlmImagesUnsupportedError,
  llmSupportsImages,
  LlmTruncatedError,
  type ChatMessage,
  type ChatPart,
} from "./llm";
import { parseTimeline, patchClip } from "./pipeline";
import { advancedOn, advancedRules, planGuidance } from "./settings";
import { ConflictError, getProject, markBusy, NotFoundError, ValidationError } from "./store";

/** Model attempts that may fail on format before the plan is given up on. */
const ATTEMPTS = 2;
const MAX_TRANSCRIPT_CHARS = 6000;
/** Frames sent with the prompt, and their width in px. */
const MAX_FRAMES = 6;
const FRAME_WIDTH = 512;
/** Words closer than this, by one speaker, are one transcript line; a line holds at most this many words. */
const LINE_GAP = 0.6;
const LINE_WORDS = 14;
/** Quiet stretches shorter than this are not listed. */
const QUIET_LINE_SECONDS = 1.5;
const BANNER_MAX_CHARS = 40;
const BANNER_SIZE = 110;
const BANNER_Y = 420;
const BANNER_STROKE = 12;
const BANNER_SECONDS = 2.2;
const MUSIC_VOLUME = 0.55;
/** Treatment windows, seconds. */
const SHAKE_SECONDS = 0.6;
const PUNCH_SECONDS = 0.8;
const SLOWMO_SECONDS = 1.2;
const FLASH_SECONDS = 0.3;
const REWIND_FLASH_SECONDS = 0.35;
const REWIND_LOOK_SECONDS = 0.8;
/** An effect at an impact starts this share of its length before it. */
const IMPACT_LEAD = 0.25;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const uid = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);

/** One beat as the model wrote it: every field is checked before use. */
interface RawBeat {
  start?: unknown;
  end?: unknown;
  role?: unknown;
  feeling?: unknown;
  treatment?: unknown;
  music?: unknown;
  banner?: unknown;
}

/** Seconds from a JSON number or a numeric string; null for anything else. */
function secondsOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
  return null;
}

/** The model's answer is not a plan (wrong shape, or nothing usable in it). */
export class PlanFormatError extends Error {
  override name = "PlanFormatError";
}

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

export interface PlanInput {
  /** Clip range in source seconds. */
  start: number;
  end: number;
  title: string;
  reason: string;
  /** Words of the whole transcript, source time; those outside the clip are ignored. */
  words: Word[];
  language: string | null;
  /** Impacts and quiet stretches of the source; null = not analysed. */
  events: SourceEvents | null;
  /** Library sounds that have a mood: the only music beds the plan may use. */
  music: LibraryItem[];
  /** Problems the review found in the previous version, to fix this time. */
  faults: ReviewFault[];
  /** The plan being replaced (empty for a first plan); shown next to the faults. */
  previous: Beat[];
  /** The creator's standing rules (`advRules`); empty = none. */
  rules: string;
}

/** A model-picked beat with the extras the compiler needs and the stored beat has no field for. */
export interface PlannedBeat {
  beat: Beat;
  /** Mood of the music bed when the treatment is "music". */
  music: MusicMood | null;
  /** Text when the treatment is "banner". */
  banner: string | null;
}

export interface PlanAnswer {
  story: string;
  beats: PlannedBeat[];
}

/**
 * Transcript lines of the clip with CLIP-RELATIVE times, e.g. `[1.2 -> 2.8] streamer: oh my god (IMPACT)`. Speaker
 * labels appear when the words carry them; impacts and quiet stretches outside speech get lines of their own.
 */
export function transcriptLines(input: Pick<PlanInput, "start" | "end" | "words" | "events">): string {
  const rel = (t: number) => (t - input.start).toFixed(1);
  const words = input.words
    .filter((word) => word.text.trim() !== "" && word.end > input.start && word.start < input.end)
    .toSorted((a, b) => a.start - b.start);
  const labelled = words.some((word) => word.speaker !== undefined);
  const rows: { at: number; line: string }[] = [];
  const spoken: { from: number; to: number }[] = [];
  let group: Word[] = [];
  const flush = () => {
    if (group.length === 0) return;
    const from = Math.max(group[0]!.start, input.start);
    const to = Math.min(group.at(-1)!.end, input.end);
    const who = labelled ? `${group[0]!.speaker ?? "unknown"}: ` : "";
    const note = impactLabel(input.events, from, to);
    spoken.push({ from, to });
    rows.push({
      at: from,
      line: `[${rel(from)} -> ${rel(to)}] ${who}${group.map((w) => w.text.trim()).join(" ")}${note ? ` (${note})` : ""}`,
    });
    group = [];
  };
  for (const word of words) {
    const last = group.at(-1);
    if (last && (word.start - last.end > LINE_GAP || word.speaker !== last.speaker || group.length >= LINE_WORDS))
      flush();
    group.push(word);
  }
  flush();
  const { events } = input;
  if (events) {
    const spokenAt = (from: number, to: number) => spoken.some((range) => range.from < to && range.to > from);
    for (const impact of events.impacts) {
      if (impact.time < input.start || impact.time > input.end || spokenAt(impact.time, impact.time)) continue;
      rows.push({ at: impact.time, line: `[${rel(impact.time)} -> ${rel(impact.time)}] (no speech, IMPACT)` });
    }
    for (const range of events.quiet) {
      const from = Math.max(range.start, input.start);
      const to = Math.min(range.end, input.end);
      if (to - from < QUIET_LINE_SECONDS || spokenAt(from, to)) continue;
      rows.push({ at: from, line: `[${rel(from)} -> ${rel(to)}] (quiet)` });
    }
    rows.sort((a, b) => a.at - b.at);
  }
  const text = rows.map((row) => row.line).join("\n");
  return text.length > MAX_TRANSCRIPT_CHARS ? `${text.slice(0, MAX_TRANSCRIPT_CHARS)}…` : text;
}

/** Moods that have at least one library sound, in the fixed mood order. */
const availableMoods = (music: LibraryItem[]) => MUSIC_MOODS.filter((mood) => music.some((item) => item.mood === mood));

/**
 * The structural part: output schema and limits. Always last in the prompt, after the editable guidance, so a custom
 * guidance can change taste but not the format the parser relies on.
 */
export function planFormat(moods: MusicMood[]): string {
  return [
    "Output format. These rules always apply and override anything above:",
    "Reply with exactly one JSON object and nothing else: no prose, no code fence, no comments. Use this shape:",
    `{"story":string,"beats":[{"start":number,"end":number,"role":${union(BEAT_ROLES)},"feeling":${union(BEAT_FEELINGS)},"treatment":${union(BEAT_TREATMENTS)},"music":${moods.length ? `${union(moods)}|null` : "null"},"banner":string|null}]}`,
    "story: one sentence that tells the whole short.",
    "Every start and end is in seconds from the START OF THE CLIP (0 = the clip's first frame) and inside the clip.",
    `Beats play in the order you list them, so the first beat in the list is the first thing the viewer sees. Beat ranges must not overlap in time: a stretch you open the short with is not played again later. Each beat is at least ${BEAT_LIMITS.min} s; at most ${BEAT_LIMITS.max} beats. Anything between beats is cut.`,
    'Exactly one treatment per beat. "music": the mood of the music bed when the treatment is "music", otherwise null.',
    moods.length
      ? `Music moods in the library: ${moods.join(", ")}. A music treatment with any other mood is dropped.`
      : 'The library has no music: never use the treatment "music".',
    `"banner": the banner text when the treatment is "banner" (ALL CAPS, at most ${BANNER_MAX_CHARS} characters, in the language spoken in the clip), otherwise null.`,
    "Escape quotes and line breaks inside JSON strings.",
  ].join("\n");
}

const union = (values: readonly string[]) => values.map((value) => `"${value}"`).join("|");

const PLAN_SYSTEM: ChatMessage = {
  role: "system",
  content:
    "You plan vertical gaming shorts as a story: beats with one feeling and one treatment each. Reply with one JSON object only, no prose.",
};

/** A frame sent along with the prompt: clip-relative time, what it shows, and the JPEG on disk. */
export interface PlanFrame {
  time: number;
  label: string;
  path: string;
}

/** Messages for one plan: facts, then (frames), then the editable guidance and rules, then the fixed output format. */
export function planMessages(input: PlanInput, guidance: string, frames: PlanFrame[] = []): ChatMessage[] {
  const length = input.end - input.start;
  const transcript = transcriptLines(input);
  const head = [
    `Clip title: ${input.title || "(none)"}`,
    `Why it was picked: ${input.reason || "(not given)"}`,
    `Clip length: ${length.toFixed(1)} seconds`,
    `Language: the banner text uses the language spoken in the clip (${input.language ?? "unknown"}).`,
    "",
    "Music beds in the library (use a mood by name):",
    input.music.length
      ? input.music
          .map(
            (item) =>
              `- ${item.mood}: "${item.name}"${item.duration === null ? "" : `, ${item.duration.toFixed(0)} s`}`,
          )
          .join("\n")
      : "(none)",
    "",
    `What is said in the clip (times in seconds from the start of the clip${input.events ? "; IMPACT marks a low-frequency thud on a sudden change of picture, quiet marks silence" : ""}${input.words.some((word) => word.speaker !== undefined) ? '; "streamer" is the person on the facecam, "other" is any other voice' : ""}):`,
    transcript || "(no speech in this clip)",
  ];
  if (input.faults.length > 0) {
    head.push("", "A review of the previous version of this short found these problems. Fix them in the new plan:");
    for (const fault of input.faults) {
      const at = fault.time === null ? "" : ` at ${fault.time.toFixed(1)} s of the finished short`;
      head.push(`- [${fault.critic}]${at}: ${fault.detail}`);
    }
    if (input.previous.length > 0) {
      head.push("", "The previous plan (clip seconds, in play order):");
      for (const beat of input.previous) {
        head.push(
          `- ${(beat.start - input.start).toFixed(1)} -> ${(beat.end - input.start).toFixed(1)}: ${beat.role}, ${beat.feeling}, ${beat.treatment}`,
        );
      }
    }
  }
  const tail = [
    "Guidance from the creator (it decides taste, structure and restraint only):",
    guidance.trim() || "(none)",
    ...(input.rules.trim() ? ["", "Standing rules from the creator. They always apply:", input.rules.trim()] : []),
    "",
    planFormat(availableMoods(input.music)),
  ];
  if (frames.length === 0) return [PLAN_SYSTEM, { role: "user", content: [...head, "", ...tail].join("\n") }];
  const parts: ChatPart[] = [
    {
      type: "text",
      text: [...head, "", "Frames of the clip follow (time in seconds from the start of the clip):"].join("\n"),
    },
  ];
  for (const frame of frames) {
    parts.push({ type: "text", text: `Frame at ${frame.time.toFixed(1)} s (${frame.label}):` });
    parts.push({ type: "image", path: frame.path });
  }
  parts.push({ type: "text", text: tail.join("\n") });
  return [PLAN_SYSTEM, { role: "user", content: parts }];
}

// ---------------------------------------------------------------------------------------------
// The model's answer
// ---------------------------------------------------------------------------------------------

function pickOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : null;
}

/** The longest stretch of `range` that no taken range covers; null when nothing is left. */
function longestFree(range: { start: number; end: number }, taken: { start: number; end: number }[]) {
  let free = [range];
  for (const cut of taken) {
    free = free.flatMap((piece) => {
      if (cut.end <= piece.start || cut.start >= piece.end) return [piece];
      const parts: typeof free = [];
      if (cut.start > piece.start) parts.push({ start: piece.start, end: cut.start });
      if (cut.end < piece.end) parts.push({ start: cut.end, end: piece.end });
      return parts;
    });
  }
  return free.toSorted((a, b) => b.end - b.start - (a.end - a.start))[0] ?? null;
}

/**
 * Validates the model's answer: beats inside the clip (the model counts from the clip start, beats are stored in
 * source time), no overlap (a later beat loses the part an earlier one already took), closed lists checked, a music or
 * banner treatment without its mood or text downgraded to "none". Throws PlanFormatError when no beat is left.
 */
export function beatsFromAnswer(raw: unknown, input: Pick<PlanInput, "start" | "end" | "music">): PlanAnswer {
  const answer = raw as { story?: unknown; beats?: unknown } | null;
  if (typeof answer !== "object" || answer === null || !Array.isArray(answer.beats))
    throw new PlanFormatError("the answer has no beats list");
  const length = input.end - input.start;
  const moods = availableMoods(input.music);
  const taken: { start: number; end: number }[] = [];
  const beats: PlannedBeat[] = [];
  for (const item of answer.beats as unknown[]) {
    if (beats.length >= BEAT_LIMITS.max) break;
    const entry = item as RawBeat | null;
    if (typeof entry !== "object" || entry === null) continue;
    const from = secondsOf(entry.start);
    const to = secondsOf(entry.end);
    if (from === null || to === null) continue;
    const free = longestFree(
      { start: input.start + clamp(from, 0, length), end: input.start + clamp(to, 0, length) },
      taken,
    );
    if (!free || free.end - free.start < BEAT_LIMITS.min) continue;
    const range = { start: round3(free.start), end: round3(free.end) };
    taken.push(range);
    let treatment = pickOf(BEAT_TREATMENTS, entry.treatment) ?? "none";
    let music: MusicMood | null = null;
    let banner: string | null = null;
    if (treatment === "music") {
      music = pickOf(moods, entry.music);
      if (!music) treatment = "none";
    } else if (treatment === "banner") {
      banner =
        typeof entry.banner === "string" ? entry.banner.replace(/\s+/g, " ").trim().slice(0, BANNER_MAX_CHARS) : "";
      if (banner === "") {
        banner = null;
        treatment = "none";
      }
    }
    beats.push({
      beat: {
        id: `b${beats.length + 1}`,
        ...range,
        role: pickOf(BEAT_ROLES, entry.role) ?? "build",
        feeling: pickOf(BEAT_FEELINGS, entry.feeling) ?? "calm",
        treatment,
      },
      music,
      banner,
    });
  }
  if (beats.length === 0) throw new PlanFormatError("no beat of the answer lies inside the clip");
  return { story: typeof answer.story === "string" ? answer.story.trim().slice(0, 300) : "", beats };
}

// ---------------------------------------------------------------------------------------------
// Compiler: treatments -> ordinary timeline items
// ---------------------------------------------------------------------------------------------

export interface CompileContext {
  /** Impacts of the source (strength 0..1); effects are placed on the strongest one inside a beat. */
  impacts: { time: number; strength: number }[];
  /** Library file of a music bed of the mood; null when there is none. */
  musicFile: (mood: MusicMood) => string | null;
}

/** A window of `length` seconds inside the beat: just before the strongest impact in it, else ending the beat. */
function windowIn(beat: Beat, length: number, impacts: CompileContext["impacts"]) {
  const len = Math.min(length, beat.end - beat.start);
  const impact = impacts
    .filter((candidate) => candidate.time >= beat.start && candidate.time <= beat.end)
    .toSorted((a, b) => b.strength - a.strength)[0];
  const start = impact ? clamp(impact.time - len * IMPACT_LEAD, beat.start, beat.end - len) : beat.end - len;
  return { start: round3(start), end: round3(start + len) };
}

function bannerElement(text: string): TextWatermark {
  return {
    id: uid(),
    kind: "text",
    x: OUTPUT_SIZE.width / 2,
    y: BANNER_Y,
    rotation: 0,
    opacity: 1,
    onThumbnail: false,
    text: text.toLocaleUpperCase(),
    font: CAPTION_FONTS.find((font) => font.family === "Anton")?.family ?? CAPTION_FONTS[0]!.family,
    size: BANNER_SIZE,
    color: "#ffffff",
    stroke: BANNER_STROKE,
    strokeColor: "#000000",
  };
}

/** Timeline items (source time) for the treatments of the planned beats, in play order of the beats. */
export function compileBeats(planned: PlannedBeat[], context: CompileContext): TimelineItem[] {
  const items: TimelineItem[] = [];
  planned.forEach(({ beat, music, banner }, index) => {
    const id = (suffix: string) => `${beat.id}-${suffix}`;
    const whole = { start: beat.start, end: beat.end };
    switch (beat.treatment) {
      case "none":
        break;
      case "rewind": {
        const next = planned[index + 1]?.beat;
        if (!next) break;
        const length = next.end - next.start;
        const flashEnd = round3(next.start + Math.min(REWIND_FLASH_SECONDS, length));
        const lookEnd = round3(next.start + Math.min(REWIND_LOOK_SECONDS, length));
        items.push({
          id: `${next.id}-rewind-flash`,
          kind: "flash",
          start: next.start,
          end: flashEnd,
          color: "#ffffff",
        });
        items.push({ id: `${next.id}-rewind-look`, kind: "look", start: next.start, end: lookEnd, look: "bw" });
        break;
      }
      case "shake":
        items.push({
          id: id("shake"),
          kind: "shake",
          ...windowIn(beat, SHAKE_SECONDS, context.impacts),
          intensity: 0.7,
        });
        break;
      case "punch_in":
        items.push({
          id: id("zoom"),
          kind: "zoom",
          ...windowIn(beat, PUNCH_SECONDS, context.impacts),
          scale: 1.6,
          x: 0.5,
          y: 0.42,
          ease: "punch",
        });
        break;
      case "push_in":
        items.push({ id: id("zoom"), kind: "zoom", ...whole, scale: 1.3, x: 0.5, y: 0.45, ease: "slow" });
        break;
      case "slowmo":
        items.push({ id: id("slowmo"), kind: "slowmo", ...windowIn(beat, SLOWMO_SECONDS, context.impacts), rate: 0.5 });
        break;
      case "cold_grade":
        items.push({ id: id("look"), kind: "look", ...whole, look: "cold" });
        break;
      case "warm_grade":
        items.push({ id: id("look"), kind: "look", ...whole, look: "warm" });
        break;
      case "flash": {
        const at = windowIn(beat, FLASH_SECONDS, context.impacts);
        items.push({ id: id("flash"), kind: "flash", ...at, color: "#ffffff" });
        break;
      }
      case "music": {
        const file = music ? context.musicFile(music) : null;
        if (file) {
          items.push({
            id: id("music"),
            kind: "music",
            start: beat.start,
            end: round3(Math.min(beat.end, beat.start + MUSIC_ITEM_MAX)),
            file,
            volume: MUSIC_VOLUME,
          });
        }
        break;
      }
      case "banner":
        if (banner) {
          items.push({
            id: id("banner"),
            kind: "overlay",
            start: beat.start,
            end: round3(Math.min(beat.end, beat.start + BANNER_SECONDS)),
            element: bannerElement(banner),
            overTeaser: false,
            animation: "pop",
          });
        }
        break;
    }
  });
  return items;
}

// ---------------------------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------------------------

/** Times (source seconds) worth showing the model: the strongest impacts of the clip, or an even spread. */
function frameTimes(input: Pick<PlanInput, "start" | "end" | "events">): { time: number; label: string }[] {
  const picks = (input.events?.impacts ?? [])
    .filter((impact) => impact.time >= input.start && impact.time <= input.end)
    .toSorted((a, b) => b.strength - a.strength)
    .slice(0, MAX_FRAMES)
    .map((impact) => ({ time: impact.time, label: "impact" }));
  if (picks.length < 3) {
    const length = input.end - input.start;
    for (const share of [0.15, 0.5, 0.85]) {
      const time = input.start + length * share;
      if (picks.every((pick) => Math.abs(pick.time - time) >= 1.5)) picks.push({ time, label: "evenly spaced" });
    }
  }
  return picks.toSorted((a, b) => a.time - b.time).slice(0, MAX_FRAMES);
}

/** JPEG files of the frames in `dir`; a frame that cannot be read is left out. */
async function grabFrames(
  sourcePath: string,
  input: Pick<PlanInput, "start" | "end" | "events">,
  dir: string,
  signal?: AbortSignal,
): Promise<PlanFrame[]> {
  const frames: PlanFrame[] = [];
  for (const [i, pick] of frameTimes(input).entries()) {
    signal?.throwIfAborted();
    try {
      const path = join(dir, `frame${i}.jpg`);
      await Bun.write(path, await grabJpeg(sourcePath, pick.time, FRAME_WIDTH));
      frames.push({ time: pick.time - input.start, label: pick.label, path });
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn(`Planner frame at ${pick.time.toFixed(1)} s skipped: ${(error as Error).message}`);
    }
  }
  return frames;
}

// ---------------------------------------------------------------------------------------------
// planClip
// ---------------------------------------------------------------------------------------------

export interface PlanOptions {
  /** Problems of the previous version, from the review loop; they go into the prompt as "fix these". */
  faults?: ReviewFault[];
  signal?: AbortSignal;
  /** Plan even when the story plan setting is off (`--advanced` for one run). */
  force?: boolean;
}

const planning = new Set<string>();

async function readJson<T>(path: string): Promise<T | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? ((await file.json()) as T) : null;
}

/**
 * Plans one clip: asks the model for beats (with the transcript, speakers, events and frames at impacts), validates
 * the answer, compiles the treatments and saves the clip's whole timeline (beats plus the compiled items) through
 * patchClip, which also drops a rendered file that the new plan makes stale. The earlier items and teaser of the
 * timeline are replaced: the plan owns the edit. Marks the project busy while it runs.
 */
export async function planClip(
  projectId: string,
  clipId: string,
  opts: PlanOptions = {},
): Promise<{ project: Project; modelCalls: number }> {
  if (!advancedOn("storyPlan", opts.force)) {
    throw new ValidationError(
      "The story plan is off: turn on Advanced mode and Story plan in Settings (the AI mode must not be off)",
    );
  }
  const { signal } = opts;
  const key = `${projectId}:${clipId}`;
  if (planning.has(key)) throw new ConflictError("This clip is already being planned");
  planning.add(key);
  const release = await markBusy(projectId).catch((error: unknown) => {
    planning.delete(key);
    throw error;
  });
  let scratch: string | null = null;
  try {
    const project = await getProject(projectId);
    const clip = project.clips.find((candidate) => candidate.id === clipId);
    if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
    if (!project.source) throw new ConflictError("The source video is not downloaded yet");
    const paths = projectPaths(projectId);
    const [transcript, library] = await Promise.all([readJson<Transcript>(paths.transcript), listLibrary()]);
    let events: SourceEvents | null = null;
    if (advancedOn("events", opts.force)) {
      try {
        events = await loadOrAnalyzeEvents(paths, project.source.duration, undefined, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn(`Event analysis failed, planning without events: ${(error as Error).message}`);
      }
    }
    const music = library.filter((item) => item.kind === "sound" && item.mood !== undefined);
    const input: PlanInput = {
      start: clip.start,
      end: clip.end,
      title: clip.title,
      reason: clip.reason,
      words: transcript?.segments.flatMap((segment) => segment.words) ?? [],
      language: transcript?.language ?? null,
      events,
      music,
      faults: opts.faults ?? [],
      previous: (opts.faults?.length ?? 0) > 0 ? (clip.timeline.beats ?? []) : [],
      rules: advancedRules(opts.force),
    };

    // Frames are a help, not a need: text-only is the fallback when the transport cannot take images.
    let frames: PlanFrame[] = [];
    if (llmSupportsImages("plan")) {
      scratch = await mkdtemp(join(tmpdir(), "gclip-plan-"));
      frames = await grabFrames(paths.source, input, scratch, signal);
    }
    const guidance = planGuidance();
    let modelCalls = 0;
    let answer: PlanAnswer | null = null;
    let failures = 0;
    let lastError: Error | null = null;
    while (!answer && failures < ATTEMPTS) {
      signal?.throwIfAborted();
      try {
        modelCalls++;
        answer = beatsFromAnswer(await chatJson("plan", planMessages(input, guidance, frames), signal), input);
      } catch (error) {
        if (error instanceof LlmImagesUnsupportedError && frames.length > 0) {
          frames = [];
          continue;
        }
        if (!(error instanceof PlanFormatError || error instanceof SyntaxError || error instanceof LlmTruncatedError))
          throw error;
        lastError = error;
        failures++;
      }
    }
    if (!answer) throw new Error(`The model did not return a usable story plan: ${lastError?.message ?? "no answer"}`);

    const items = compileBeats(answer.beats, {
      impacts: events?.impacts ?? [],
      musicFile: (mood) => music.find((item) => item.mood === mood)?.file ?? null,
    });
    const timeline = parseTimeline({ items, teaser: null, beats: answer.beats.map((planned) => planned.beat) });
    signal?.throwIfAborted();
    return { project: await patchClip(projectId, clipId, { timeline }), modelCalls };
  } finally {
    planning.delete(key);
    if (scratch) await rm(scratch, { recursive: true, force: true });
    await release();
  }
}
