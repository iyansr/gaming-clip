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
import { BEAT_LIMITS, ITEM_LIMITS, MUSIC_ITEM_MAX } from "../shared/effects";
import { computeLayout } from "../shared/layout";
import { buildTimeMap } from "../shared/timemap";
import {
  BEAT_FEELINGS,
  BEAT_ROLES,
  BEAT_TREATMENTS,
  MUSIC_MOODS,
  OUTPUT_SIZE,
  type Beat,
  type Clip,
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
import { audioEventsOf, type AudioEvent } from "./audiotags";
import { BIN, projectPaths } from "./config";
import { run } from "./exec";
import { grabJpeg } from "./frames";
import { audioTagLabel } from "./highlights";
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
/**
 * Where the banner may go: the largest free vertical band of the output frame once the caption block (CAPTION_HALF
 * centred on `captionY`) and the facecam panel are taken out, with BANNER_MARGIN px kept clear. When no band is tall
 * enough, the row farther from the captions out of BANNER_Y_TOP and BANNER_Y_LOW.
 */
const CAPTION_HALF = 230;
const BANNER_MARGIN = 40;
const BANNER_Y_TOP = 420;
const BANNER_Y_LOW = 1500;
const DEFAULT_CAPTION_Y = 0.7;
/**
 * A beat edge that cuts a sentence (inside a word, or between two words of one sentence) moves to the nearest speech
 * gap within SNAP_RADIUS seconds. A gap is a pause of at least SNAP_PAUSE seconds, a sentence end or a change of
 * speaker; the edge sits SNAP_PAD seconds from the word it keeps.
 */
const SNAP_RADIUS = 0.6;
const SNAP_PAUSE = 0.25;
const SNAP_PAD = 0.12;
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

/** A stretch of the source where the picture is frozen, black or very dark: a beat should not end (or start) inside it. */
export interface AvoidRange {
  start: number;
  end: number;
  kind: "frozen" | "black" | "dark";
}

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
  /** Non-speech sounds (laughter, screaming; `audioEventsOf`), only with the Advanced events feature on; absent = none shown. */
  audioEvents?: AudioEvent[];
  /** Source ranges whose picture is frozen or black (events.frozen, QA black faults of the review); absent = none known. */
  avoid?: AvoidRange[];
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
 * labels appear when the words carry them; impacts, quiet stretches and non-speech sounds (`laughter`) outside speech
 * get lines of their own, and the ones inside a spoken line are noted on it.
 */
export function transcriptLines(
  input: Pick<PlanInput, "start" | "end" | "words" | "events"> & Partial<Pick<PlanInput, "audioEvents">>,
): string {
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
    const note = [impactLabel(input.events, from, to), audioTagLabel(input.audioEvents, from, to)]
      .filter(Boolean)
      .join(", ");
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
  const { events, audioEvents } = input;
  const spokenAt = (from: number, to: number) => spoken.some((range) => range.from < to && range.to > from);
  if (events) {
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
  }
  for (const sound of audioEvents ?? []) {
    const from = Math.max(sound.start, input.start);
    const to = Math.min(sound.end, input.end);
    if (!audioTagLabel([{ ...sound, start: from, end: to }], from, to) || spokenAt(from, to)) continue;
    rows.push({ at: from, line: `[${rel(from)} -> ${rel(to)}] (no speech, ${sound.label})` });
  }
  if (events || audioEvents?.length) rows.sort((a, b) => a.at - b.at);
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
    `What is said in the clip (times in seconds from the start of the clip${input.events ? "; IMPACT marks a low-frequency thud on a sudden change of picture, quiet marks silence" : ""}${input.words.some((word) => word.speaker !== undefined) ? '; "streamer" is the person on the facecam, "other" is any other voice' : ""}${input.audioEvents?.length ? '; a sound name in parentheses, such as "laughter" or "screaming", is a non-speech sound heard there' : ""}):`,
    transcript || "(no speech in this clip)",
  ];
  if (input.avoid?.length) {
    head.push(
      "",
      "Stretches where the picture is frozen, black or very dark (clip seconds). Do not drop a moment only because it lies in one: the code moves a beat edge out of such a stretch. Prefer beats that do not end inside one, and end the short on the payoff or the streamer's face:",
      ...input.avoid.map(
        (range) =>
          `- ${(range.start - input.start).toFixed(1)} -> ${(range.end - input.start).toFixed(1)}: ${range.kind}`,
      ),
    );
  }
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

/** A gap between two words where a sentence can be cut cleanly; `from` is -Infinity before the first word. */
interface SpeechGap {
  from: number;
  to: number;
}

/** Pauses, sentence ends and speaker changes between the words, plus the silence before the first and after the last. */
export function speechGaps(words: Word[]): SpeechGap[] {
  const spoken = words.filter((word) => word.text.trim() !== "").toSorted((a, b) => a.start - b.start);
  if (spoken.length === 0) return [];
  const gaps: SpeechGap[] = [{ from: -Infinity, to: spoken[0]!.start }];
  for (let i = 1; i < spoken.length; i++) {
    const prev = spoken[i - 1]!;
    const next = spoken[i]!;
    const gap = next.start - prev.end;
    const sentenceEnd = /[.!?…]["')\]]*$/.test(prev.text.trim());
    if (gap >= SNAP_PAUSE || sentenceEnd || (prev.speaker !== undefined && next.speaker !== prev.speaker)) {
      gaps.push({ from: prev.end, to: Math.max(prev.end, next.start) });
    }
  }
  gaps.push({ from: spoken.at(-1)!.end, to: Infinity });
  return gaps;
}

/**
 * The edge moved to the nearest clean speech gap within SNAP_RADIUS when it cuts a sentence; unchanged when it is
 * already in a gap, when no gap is near, or when the move would leave [lo, hi]. A start edge sits just before the next
 * word, an end edge just after the previous one.
 */
export function snapEdge(edge: number, kind: "start" | "end", gaps: SpeechGap[], lo: number, hi: number): number {
  if (gaps.some((gap) => edge >= gap.from - 0.02 && edge <= gap.to + 0.02)) return edge;
  let best = edge;
  let bestDistance = SNAP_RADIUS + 1e-9;
  for (const gap of gaps) {
    const pad = Math.min(SNAP_PAD, (gap.to - gap.from) / 2);
    const point = kind === "start" ? gap.to - pad : gap.from + pad;
    if (!Number.isFinite(point) || point < lo || point > hi) continue;
    const distance = Math.abs(point - edge);
    if (distance < bestDistance) {
      best = point;
      bestDistance = distance;
    }
  }
  return best;
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end - 1e-6 && a.end > b.start + 1e-6;

/**
 * Code guards on a beat the model asked for: edges move off a cut sentence (see `snapEdge`), and an end inside a frozen
 * or black range moves back to where that range starts. A change that would make the beat shorter than BEAT_LIMITS.min
 * or run into a beat already taken is not made.
 */
function refineBeat(
  range: { start: number; end: number },
  input: Pick<PlanInput, "start" | "end"> & Partial<Pick<PlanInput, "words" | "avoid">>,
  taken: { start: number; end: number }[],
): { start: number; end: number } {
  const fits = (candidate: { start: number; end: number }) =>
    candidate.end - candidate.start >= BEAT_LIMITS.min && !taken.some((other) => overlaps(candidate, other));
  let result = range;
  const gaps = speechGaps(input.words ?? []);
  if (gaps.length > 0) {
    const start = round3(snapEdge(range.start, "start", gaps, input.start, range.end - BEAT_LIMITS.min));
    const end = round3(snapEdge(range.end, "end", gaps, start + BEAT_LIMITS.min, input.end));
    for (const candidate of [
      { start, end },
      { start, end: range.end },
      { start: range.start, end },
    ]) {
      if (fits(candidate)) {
        result = candidate;
        break;
      }
    }
  }
  for (const stretch of input.avoid ?? []) {
    if (stretch.kind === "frozen") continue;
    // A beat that opens on a black or dark stretch opens on the next visible picture (and off a cut sentence).
    if (result.start < stretch.start - 1e-6 || result.start >= stretch.end - 0.05) continue;
    const start = round3(snapEdge(stretch.end, "start", gaps, stretch.end, result.end - BEAT_LIMITS.min));
    if (fits({ start, end: result.end })) result = { start, end: result.end };
  }
  for (const stretch of input.avoid ?? []) {
    if (result.end <= stretch.start + 1e-6 || result.end > stretch.end + 0.05) continue;
    // Back to where the stretch starts, then off a cut sentence again without going back into it.
    const limit = stretch.start;
    const end = round3(Math.min(limit, snapEdge(limit, "end", gaps, result.start + BEAT_LIMITS.min, limit)));
    if (fits({ start: result.start, end })) result = { start: result.start, end };
  }
  return result;
}

/**
 * Validates the model's answer: beats inside the clip (the model counts from the clip start, beats are stored in
 * source time), no overlap (a later beat loses the part an earlier one already took), edges moved off a cut sentence
 * and an end inside a frozen or black stretch moved back (`refineBeat`), closed lists checked, a music or banner
 * treatment without its mood or text downgraded to "none". Throws PlanFormatError when no beat is left.
 */
export function beatsFromAnswer(
  raw: unknown,
  input: Pick<PlanInput, "start" | "end" | "music"> & Partial<Pick<PlanInput, "words" | "avoid">>,
): PlanAnswer {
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
    const range = refineBeat({ start: round3(free.start), end: round3(free.end) }, input, taken);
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
  /** 0..1 vertical centre of the caption block (`clip.settings.captionY`); the banner stays clear of it. Default 0.7. */
  captionY?: number;
  /** Output rows of the facecam panel in the clip's layout; the banner stays clear of it. Absent or null = no panel. */
  camBand?: { from: number; to: number } | null;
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

/** Centre row of a banner that covers neither the captions (centred at `captionY`, 0..1) nor the facecam panel. */
export function bannerRow(captionY: number, cam: { from: number; to: number } | null = null): number {
  const height = OUTPUT_SIZE.height;
  const caption = captionY * height;
  const bands = [{ from: caption - CAPTION_HALF, to: caption + CAPTION_HALF }, ...(cam ? [cam] : [])].toSorted(
    (a, b) => a.from - b.from,
  );
  const free: { from: number; to: number }[] = [];
  let cursor = 0;
  for (const band of bands) {
    if (band.from > cursor) free.push({ from: cursor, to: Math.min(band.from, height) });
    cursor = Math.max(cursor, band.to);
  }
  if (cursor < height) free.push({ from: cursor, to: height });
  const widest = free.toSorted((a, b) => b.to - b.from - (a.to - a.from))[0];
  if (widest && widest.to - widest.from >= BANNER_SIZE + 2 * BANNER_MARGIN)
    return round3((widest.from + widest.to) / 2);
  return Math.abs(BANNER_Y_TOP - caption) >= Math.abs(BANNER_Y_LOW - caption) ? BANNER_Y_TOP : BANNER_Y_LOW;
}

function bannerElement(text: string, y: number): TextWatermark {
  return {
    id: uid(),
    kind: "text",
    x: OUTPUT_SIZE.width / 2,
    y,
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
    // A whole-beat item lasts at most ITEM_LIMITS.max: a longer beat gets it over its first part only.
    const whole = { start: beat.start, end: round3(Math.min(beat.end, beat.start + ITEM_LIMITS.max)) };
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
            element: bannerElement(banner, bannerRow(context.captionY ?? DEFAULT_CAPTION_Y, context.camBand ?? null)),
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

/** At most this many frozen/black stretches go to the model (the longest ones). */
const MAX_AVOID = 12;

/**
 * Dark stretches are found from the brightness of the source: one ffmpeg pass over the clip at DARK_FPS samples a
 * second. A sample is dark when its mean luma (0..255; limited-range black is 16) is at most DARK_YAVG and below
 * DARK_SHARE of the clip's median, so a game that is dark throughout does not mark everything; a run of dark samples
 * is a stretch from DARK_MIN_SECONDS on.
 */
const DARK_FPS = 5;
const DARK_YAVG = 32;
const DARK_SHARE = 0.7;
const DARK_MIN_SECONDS = 0.6;

/** Mean luma samples from `signalstats` metadata text (`pts_time:` line, then `YAVG=` line); time = `offset` + pts. */
export function parseBrightness(text: string, offset: number): { time: number; yavg: number }[] {
  const samples: { time: number; yavg: number }[] = [];
  for (const match of text.matchAll(/pts_time:([\d.]+)\s+lavfi\.signalstats\.YAVG=([\d.]+)/g)) {
    samples.push({ time: offset + Number(match[1]), yavg: Number(match[2]) });
  }
  return samples;
}

/** Runs of dark samples (see DARK_YAVG) as ranges of kind "dark". */
export function darkRanges(samples: { time: number; yavg: number }[]): AvoidRange[] {
  if (samples.length === 0) return [];
  const median = samples.map((sample) => sample.yavg).toSorted((a, b) => a - b)[samples.length >> 1]!;
  const ranges: AvoidRange[] = [];
  let from: number | null = null;
  let last = 0;
  const close = () => {
    if (from !== null && last + 1 / DARK_FPS - from >= DARK_MIN_SECONDS) {
      ranges.push({ start: round3(from), end: round3(last + 1 / DARK_FPS), kind: "dark" });
    }
    from = null;
  };
  for (const sample of samples) {
    if (sample.yavg <= DARK_YAVG && sample.yavg < DARK_SHARE * median) {
      from ??= sample.time;
      last = sample.time;
    } else close();
  }
  close();
  return ranges;
}

/** Dark stretches of the source between `start` and `end`; one ffmpeg pass, a second or two for a clip. */
export async function measureDark(
  sourcePath: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<AvoidRange[]> {
  const { stdout } = await run(
    BIN.ffmpeg,
    [
      "-nostdin",
      "-v",
      "error",
      "-ss",
      start.toFixed(3),
      "-t",
      (end - start).toFixed(3),
      "-i",
      sourcePath,
      "-an",
      "-vf",
      `fps=${DARK_FPS},scale=64:36,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`,
      "-f",
      "null",
      "-",
    ],
    { signal },
  );
  return darkRanges(parseBrightness(stdout, start));
}

/**
 * Stretches of the source inside the clip whose picture is frozen or black. Sources: the frozen ranges of the source
 * events, and, when the faults come from a review, the black and frozen faults of the clip's measured render, mapped
 * from output time back to source time through the time map of the timeline that was rendered (intro, teaser, beats
 * and slowmo all shift output time). A QA record of another render is ignored.
 */
export function avoidRanges(
  clip: Pick<Clip, "start" | "end" | "timeline" | "settings" | "qa" | "render">,
  events: SourceEvents | null,
  faults: ReviewFault[],
  library: LibraryItem[],
  dark: AvoidRange[] = [],
): AvoidRange[] {
  const found: AvoidRange[] = [];
  const add = (start: number, end: number, kind: AvoidRange["kind"]) => {
    const from = Math.max(start, clip.start);
    const to = Math.min(end, clip.end);
    if (to - from > 0) found.push({ start: round3(from), end: round3(to), kind });
  };
  for (const range of events?.frozen ?? []) add(range.start, range.end, "frozen");
  for (const range of dark) add(range.start, range.end, range.kind);
  const { qa } = clip;
  if (faults.length > 0 && qa && qa.renderedAt === clip.render.renderedAt) {
    const lengthOf = (file: string | null) => library.find((item) => item.file === file)?.duration ?? 0;
    const map = buildTimeMap(
      { start: clip.start, end: clip.end, timeline: clip.timeline },
      { introDuration: lengthOf(clip.settings.intro), outroDuration: lengthOf(clip.settings.outro) },
    );
    for (const fault of qa.faults) {
      if ((fault.check !== "black" && fault.check !== "frozen") || fault.time === null) continue;
      const at = map.toSource(fault.time);
      if (at === null) continue;
      const length = Number(/for (\d+(?:\.\d+)?) s/.exec(fault.detail)?.[1]);
      add(at, at + (length > 0 ? length : 0.5), fault.check);
    }
  }
  return found
    .toSorted((a, b) => b.end - b.start - (a.end - a.start))
    .slice(0, MAX_AVOID)
    .toSorted((a, b) => a.start - b.start);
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
    // Brightness evidence: a beat should not open or end on a near-black stretch the events do not call black.
    let dark: AvoidRange[] = [];
    if (advancedOn("events", opts.force)) {
      try {
        dark = await measureDark(paths.source, clip.start, clip.end, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn(`Brightness scan failed, planning without it: ${(error as Error).message}`);
      }
    }
    const audioEvents = transcript && advancedOn("events", opts.force) ? audioEventsOf(transcript) : [];
    const music = library.filter((item) => item.kind === "sound" && item.mood !== undefined);
    const avoid = avoidRanges(clip, events, opts.faults ?? [], library, dark);
    const input: PlanInput = {
      start: clip.start,
      end: clip.end,
      title: clip.title,
      reason: clip.reason,
      words: transcript?.segments.flatMap((segment) => segment.words) ?? [],
      language: transcript?.language ?? null,
      ...(audioEvents.length > 0 ? { audioEvents } : {}),
      events,
      music,
      faults: opts.faults ?? [],
      previous: (opts.faults?.length ?? 0) > 0 ? (clip.timeline.beats ?? []) : [],
      rules: advancedRules(opts.force),
      ...(avoid.length > 0 ? { avoid } : {}),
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

    const layout = computeLayout(
      { width: project.source.width, height: project.source.height },
      project.webcam.rect,
      clip.settings,
      OUTPUT_SIZE,
    );
    const cam = layout.layers.find((layer) => layer.role === "cam");
    const items = compileBeats(answer.beats, {
      impacts: events?.impacts ?? [],
      captionY: clip.settings.captionY,
      camBand: cam ? { from: cam.dst.y, to: cam.dst.y + cam.dst.h } : null,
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
