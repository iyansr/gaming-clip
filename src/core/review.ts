/**
 * Review loop of a rendered short (Advanced mode, "review" feature): plan, render, measure, three critics that never
 * saw the plan, a judge; faults go back to the planner. It stops on a pass, after three rounds, or when the fault
 * count does not fall. A clip that never passes is kept and marked "needs review" with its faults.
 *
 * The loop (`runReview`) takes its collaborators as arguments so it can be tested without a model, a render or
 * ffmpeg; `reviewClip` wires the real ones.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCues, getCaptionStyle } from "../shared/captions";
import { buildMainTimeMap, buildTimeMap, hasRetiming, mapWords, type TimeMap } from "../shared/timemap";
import {
  BEAT_TREATMENTS,
  type Clip,
  type ClipQa,
  type ClipReview,
  type Project,
  type ReviewCritic,
  type ReviewFault,
  type Transcript,
  type Word,
} from "../shared/types";
import { LIBRARY_DIR, projectPaths } from "./config";
import { type ContactSheet, makeContactSheets } from "./contactsheet";
import { probeMedia, requireLibraryFile } from "./fx";
import {
  type ChatMessage,
  type ChatPart,
  chatJson,
  LlmImagesUnsupportedError,
  LlmTruncatedError,
  llmSupportsImages,
} from "./llm";
import { renderProjectClip } from "./pipeline";
import { planClip } from "./planner";
import { qaClip } from "./qa";
import { advancedLoudnessTarget, advancedOn, advancedRules, llmConfigured } from "./settings";
import { ConflictError, getProject, NotFoundError, updateProject, ValidationError } from "./store";

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

export const MAX_REVIEW_ROUNDS = 3;

/**
 * What the critics cannot do. Shown next to a review result in the UI and the CLI: a verdict of "passed" is not a
 * promise about the parts below.
 */
export const REVIEW_LIMITS =
  "The critics see sampled pictures, the words as spoken and measured numbers. They cannot hear the mix (music, " +
  "effects and voice levels) or see motion between the sampled frames, and a picture grid cannot show a one-frame " +
  "defect. Only the measured quality checks cover those.";

/** QA checks an edit of the cut cannot fix (the mix is not changed by this loop); they stay in clip.qa only. */
const NOT_FIXABLE_BY_EDIT = new Set(["loudness", "truePeak"]);
/** Answers of the model are asked for once more when malformed. */
const ATTEMPTS = 2;
const MAX_CRITIC_FAULTS = 5;
const MAX_JUDGE_FAULTS = 8;
/** Faults no lever can fix that one critic may list, and the most kept for a review. */
const MAX_CRITIC_UNFIXABLE = 5;
const MAX_UNFIXABLE = 8;
const MAX_DETAIL = 400;
/** A QA fault and a judge fault this close (output seconds) are one fault. */
const SAME_FAULT = 0.5;
/** Words closer than this belong to one stretch of speech / one caption line. */
const SPEECH_GAP = 0.4;
const LINE_GAP = 0.7;
const LINE_WORDS = 14;

/** Starts the detail of a fault that only says a critic gave no usable answer; shown, but not sent to the planner. */
const UNUSABLE = "No usable answer: ";
/** Stored with a review of a clip whose hand-edited timeline the planner may not replace. */
const HAND_EDITED =
  "This clip has a hand-edited timeline, so the review ran one round and did not re-plan it: the faults are listed for you to fix by hand.";

const CRITICS = ["story", "captions", "technical"] as const;
type Critic = (typeof CRITICS)[number];
const FAULT_CRITICS = new Set<unknown>(["story", "captions", "technical", "qa"]);

// ---------------------------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------------------------

/**
 * What the editor (the AI planner that gets the faults back) can change and what it cannot. Every critic and the judge
 * get it: a fault about something outside the levers is a loop that cannot end, so it goes to "unfixable" instead.
 */
const EDITOR_LEVERS = `What can be fixed. The editor that reads your faults is an AI planner. It can only: choose which source ranges (beats) play and in what order (cut, shorten, extend, reorder, drop a part, open on the loudest moment, move the reaction or payoff); give a beat one treatment out of ${BEAT_TREATMENTS.join(", ")} (cold_grade and warm_grade are whole-look grades, banner is a short text line, music picks a music mood); and nothing else. It cannot change: caption wording, spelling, timing, size, colour or position (captions are generated from what was said); the layout, the crop, the facecam position or size, framing; picture quality, resolution or the colour of the source footage; the audio mix; what happened on stream.`;

const CRITIC_INTRO = `You review a finished vertical short (9:16, made from a gaming stream) before it is posted. You see the rendered result only: picture grids, the words as spoken in output order, and measured numbers. Judge what you can see and read; if the material does not allow a judgement, answer "unknown" instead of guessing. Never praise, never pad.

${EDITOR_LEVERS}

A fault is a concrete problem that those levers can fix; its detail says which part to cut, move or treat. A problem the levers cannot fix is not a fault: list it under "unfixable" (it is shown to the user, it is not sent to the editor and it does not fail the short).`;

const RUBRICS: Record<Critic, string> = {
  story: `You are the STORY critic. Rubric:
- The first 3 seconds give a reason to keep watching (a hook: the loudest, funniest or most surprising moment, or a clear question).
- Setup, build and payoff are in a clear order; the payoff is not missing, cut off or spoiled early.
- A viewer who never saw the stream can follow what happens and why it matters.
- No dead stretch: a long part where nothing changes in the pictures and nobody speaks, or a gap or near-black frame before the key moment (fixable: cut it or start the beat later).
- The short ends on the payoff or the reaction to it, not in the middle of a sentence or a build-up.`,
  captions: `You are the CAPTIONS critic. The captions are generated from the transcript and drawn by the renderer; the editor cannot change their wording, spelling, timing, size, colour or position. You get the list of captions that are drawn (their text and output seconds). That list is exact: a caption in it IS on screen during its interval, so never report it as missing, never ask for its text to change and never ask for a phrase to be "burned in". Rubric (these are the only fixable caption faults):
- A banner, flash or effect covers a caption, or a caption covers the key action, at a time the pictures show it.
- A cut starts or ends in the middle of a sentence, so the first or last caption is a fragment (fixable: move the edge of the beat).
- The words listed are said over a picture that does not fit them, such as a black frame (fixable: choose another range).
Anything else about captions (wording, timing, style, readability, placement over the facecam, speaker colours) goes under "unfixable". For every fault give in "seen" the picture number and the output second you looked at; a fault without it is discarded.`,
  technical: `You are the TECHNICAL critic. Rubric:
- Sampled frames are sharp enough; no frame is black, blank or broken (a frame at a measured fault time is attached). A black or blank frame at the edge of a beat is fixable (move the cut); sharpness of the source is not.
- Pace and length from the numbers: duration fits a short (about 15-60 s), the speech share and the longest gap without speech do not suggest dead air (fixable: trim, reorder, add a treatment).
- Treat the measured faults as true. Explain what edit could remove them.
- Framing, crop, facecam, overlays that are part of the source and the colour of the source are not editable: report them under "unfixable".
- Loudness and true peak are measured over the whole file: judge them from the numbers only, and they are not fixable here.`,
};

const CRITIC_FORMAT = `Answer with one JSON object only, no other text:
{"verdict": "ok" | "faults" | "unknown", "faults": [{"time": <output second or null>, "seen": "<picture number and output second you saw it at, or the words you read>", "detail": "<what is wrong and which lever fixes it, one sentence>"}], "unfixable": [{"time": <output second or null>, "detail": "<a problem no lever can fix, one sentence>"}]}
"ok" needs "faults": []. "faults" needs 1 to ${MAX_CRITIC_FAULTS} entries, most important first. "unfixable" is optional, at most ${MAX_CRITIC_UNFIXABLE} entries.`;

const JUDGE_INTRO = `You are the judge of a review of a finished vertical short. Three critics (story, captions, technical) gave their findings and measured quality checks are attached. Decide:
- Merge duplicates. Drop findings that are vague, petty, or not supported by the evidence given.
- Drop every finding that asks for something the editor cannot change (see below), even when a critic put it among its faults.
- The list of drawn captions is exact. Drop a finding that a caption is missing or wrong when the list shows it.
- Keep every measured fault that an edit of the cut can fix (flash, black, frozen, soundOverVoice) with critic "qa".
- Loudness and true-peak faults are not fixable by an edit; do not fail the short for them alone.
- "pass" is true only when no fault remains. If "pass" is false, give the faults that the editor must fix, most important first.
- A critic that answered "unknown" gave no finding; do not invent one for it.

${EDITOR_LEVERS}`;

const JUDGE_FORMAT = `Answer with one JSON object only, no other text:
{"pass": true | false, "faults": [{"critic": "story" | "captions" | "technical" | "qa", "time": <output second or null>, "detail": "<what to change, one sentence>"}]}
"pass": true needs "faults": []. "pass": false needs 1 to ${MAX_JUDGE_FAULTS} entries.`;

const withRules = (text: string, rules: string) =>
  rules.trim() ? `${text}\n\nRules of this user. The short must follow them:\n${rules.trim()}` : text;

// ---------------------------------------------------------------------------------------------
// Artefacts: transcript in output order, metrics
// ---------------------------------------------------------------------------------------------

export interface SpokenWord {
  text: string;
  /** Output seconds. */
  start: number;
  end: number;
  speaker?: Word["speaker"];
}

/**
 * The words of the clip as they are heard in the output file. A source moment that plays twice (a teaser copy) is
 * listed twice; a slowed part is stretched by its rate; a reordered beat comes where it now plays.
 */
export function spokenWords(words: Word[], segments: TimeMap["segments"]): SpokenWord[] {
  const spoken: SpokenWord[] = [];
  for (const segment of segments) {
    for (const word of words) {
      if (word.start < segment.srcStart || word.start >= segment.srcEnd) continue;
      const start = segment.outStart + (word.start - segment.srcStart) / segment.rate;
      const end = segment.outStart + (Math.min(word.end, segment.srcEnd) - segment.srcStart) / segment.rate;
      spoken.push({
        text: word.text,
        start,
        end: Math.max(end, start),
        speaker: word.speaker,
      });
    }
  }
  return spoken.toSorted((a, b) => a.start - b.start);
}

const seconds = (n: number) => n.toFixed(1);

/** Caption-like lines `[from-to s] speaker: text`; a line ends on a pause, a speaker change or after 14 words. */
export function formatSpoken(words: SpokenWord[]): string {
  if (!words.length) return "(nobody speaks)";
  const labelled = words.some((word) => word.speaker);
  const lines: string[] = [];
  let line: SpokenWord[] = [];
  const flush = () => {
    if (!line.length) return;
    const who = labelled ? `${line[0]!.speaker ?? "unknown"}: ` : "";
    lines.push(
      `[${seconds(line[0]!.start)}-${seconds(line.at(-1)!.end)} s] ${who}${line.map((word) => word.text.trim()).join(" ")}`,
    );
    line = [];
  };
  for (const word of words) {
    const last = line.at(-1);
    if (last && (word.start - last.end > LINE_GAP || word.speaker !== last.speaker || line.length >= LINE_WORDS))
      flush();
    line.push(word);
  }
  flush();
  return lines.join("\n");
}

/** Stretches of speech in output seconds (words closer than SPEECH_GAP merge). */
function speechStretches(words: SpokenWord[]): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  for (const word of words) {
    const last = ranges.at(-1);
    if (last && word.start - last.end < SPEECH_GAP) last.end = Math.max(last.end, word.end);
    else ranges.push({ start: word.start, end: word.end });
  }
  return ranges;
}

/** Numbers the technical critic gets (and the judge): length, loudness, speech share, longest silence, QA faults. */
export function formatMetrics(duration: number, words: SpokenWord[], qa: ClipQa | null): string {
  const stretches = speechStretches(words);
  const speech = stretches.reduce((sum, range) => sum + (range.end - range.start), 0);
  let longestGap = 0;
  let cursor = 0;
  for (const range of stretches) {
    longestGap = Math.max(longestGap, range.start - cursor);
    cursor = range.end;
  }
  longestGap = Math.max(longestGap, duration - cursor);
  const lines = [
    `Duration: ${duration.toFixed(1)} s`,
    `Words spoken: ${words.length} (${(words.length / Math.max(duration, 0.1)).toFixed(1)} per second)`,
    `Speech share: ${Math.round((speech / Math.max(duration, 0.1)) * 100)} % of the duration`,
    `Longest stretch without speech: ${longestGap.toFixed(1)} s`,
  ];
  if (qa) {
    lines.push(
      `Integrated loudness: ${qa.loudness === null ? "n/a" : `${qa.loudness.toFixed(1)} LUFS`}`,
      `True peak: ${qa.truePeak === null ? "n/a" : `${qa.truePeak.toFixed(1)} dBTP`}`,
      qa.faults.length
        ? `Measured faults:\n${qa.faults.map((fault) => `- ${faultText(fault.check, fault.time, fault.detail)}`).join("\n")}`
        : "Measured faults: none",
    );
  } else {
    lines.push("Measured quality checks: not available");
  }
  return lines.join("\n");
}

const faultText = (check: string, time: number | null, detail: string) =>
  `${check}${time === null ? "" : ` at ${seconds(time)} s`}: ${detail}`;

/** One caption as the renderer draws it: output seconds and the text on screen. */
export interface CaptionLine {
  start: number;
  end: number;
  text: string;
}

/**
 * The captions of the finished file, from the same cue builder and time map the render uses (a caption of a source
 * moment that plays twice, e.g. in a teaser copy, is listed twice). Null when captions are switched off.
 */
export function captionLines(
  clip: Pick<Clip, "start" | "end" | "timeline"> & { settings: Pick<Clip["settings"], "subtitles" | "captionStyle"> },
  words: Word[],
  map: TimeMap,
): CaptionLine[] | null {
  const { subtitles, captionStyle } = clip.settings;
  if (!subtitles || !captionStyle) return null;
  const timed = { start: clip.start, end: clip.end, timeline: clip.timeline };
  const main = buildMainTimeMap(timed);
  const cues = hasRetiming(timed)
    ? buildCues(mapWords(words, main), 0, main.duration, captionStyle)
    : buildCues(words, clip.start, clip.end, captionStyle);
  const upper = getCaptionStyle(captionStyle).uppercase;
  const lines: CaptionLine[] = [];
  for (const cue of cues) {
    const source = main.toSource(cue.start);
    if (source === null) continue;
    const joined = cue.words.map((word) => word.text.trim()).join(" ");
    const text = upper ? joined.toUpperCase() : joined;
    for (const start of map.toOutput(source)) {
      lines.push({ start, end: Math.min(start + (cue.end - cue.start), map.duration), text });
    }
  }
  return lines.toSorted((a, b) => a.start - b.start);
}

/** The caption list as the captions critic and the judge read it. */
export function formatCaptionLines(lines: CaptionLine[] | null): string {
  if (lines === null)
    return "Captions are switched off for this short: nothing is drawn, so report nothing about captions.";
  if (!lines.length) return "(no caption is drawn)";
  return lines.map((line) => `[${seconds(line.start)}-${seconds(line.end)} s] ${line.text}`).join("\n");
}

/** Seconds either side of a caption in which a critic's time still counts as "while it is up" (frame sampling). */
const CAPTION_TOLERANCE = 0.25;
/** A quoted phrase is looked for in captions this close (seconds) to the time of the claim. */
const QUOTE_WINDOW = 1.5;
/** The claim says something is absent or asks for it to be added: wording of "missing caption" claims. */
const MISSING_CLAIM =
  /\b(?:missing|absent|omitted|no captions?|not (?:\w+ ){0,2}(?:shown|visible|displayed|burn\w*|drawn|rendered|appear\w*|present|on screen)|never (?:\w+ )?(?:shown|appears?|visible)|(?:does|did|do)(?:n't| not) (?:\w+ )?(?:appear|show|display)|isn't (?:shown|visible|there)|burn(?:ed|t)?(?: in)?|add(?:ed)? (?:a )?captions?)/i;

const normalise = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const quotedPhrases = (text: string) =>
  [...text.matchAll(/["“]([^"“”]{2,})["”]/g)].map((match) => normalise(match[1]!)).filter(Boolean);

/**
 * A caption claim the caption list contradicts: "missing" at a time a caption covers, or a quoted phrase that a
 * caption near that time holds. Also any caption claim when captions are off (nothing is drawn, nothing to judge).
 */
export function contradictsCaptions(fault: ReviewFault, lines: CaptionLine[] | null): boolean {
  if (fault.critic !== "captions") return false;
  if (lines === null) return true;
  if (!MISSING_CLAIM.test(fault.detail)) return false;
  const time = fault.time;
  if (
    time !== null &&
    lines.some((line) => time >= line.start - CAPTION_TOLERANCE && time <= line.end + CAPTION_TOLERANCE)
  )
    return true;
  const near =
    time === null
      ? lines
      : lines.filter((line) => line.end >= time - QUOTE_WINDOW && line.start <= time + QUOTE_WINDOW);
  return quotedPhrases(fault.detail).some((phrase) => near.some((line) => normalise(line.text).includes(phrase)));
}

export interface ReviewArtefacts {
  duration: number;
  sheets: ContactSheet[];
  faultFrames: { path: string; time: number }[];
  /** The words as spoken in output order. */
  transcript: string;
  /** The captions as drawn (`captionLines`); null when captions are off. */
  captions: CaptionLine[] | null;
  metrics: string;
  /** Removes the files the artefacts live in. */
  cleanup: () => Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------

/** The model answered with JSON of the wrong shape. Asked once more, like autoedit does. */
export class ReviewFormatError extends Error {
  override name = "ReviewFormatError";
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseFaults(
  raw: unknown,
  max: number,
  duration: number,
): { critic: unknown; time: number | null; detail: string; seen: string }[] {
  if (!Array.isArray(raw)) throw new ReviewFormatError('"faults" is not an array');
  if (raw.length > max) throw new ReviewFormatError(`more than ${max} faults`);
  return raw.map((entry) => {
    if (!isObject(entry)) throw new ReviewFormatError("a fault is not an object");
    const detail = typeof entry.detail === "string" ? entry.detail.trim() : "";
    if (!detail) throw new ReviewFormatError("a fault has no detail");
    const time = entry.time ?? null;
    if (time !== null && (typeof time !== "number" || !Number.isFinite(time)))
      throw new ReviewFormatError("a fault time is not a number or null");
    return {
      critic: entry.critic,
      time: time === null ? null : Math.min(Math.max(time, 0), duration),
      detail: detail.slice(0, MAX_DETAIL),
      seen: typeof entry.seen === "string" ? entry.seen.trim() : "",
    };
  });
}

/**
 * Problems a critic found that no lever of the editor can fix. Informational, so a malformed entry is skipped rather
 * than failing the answer.
 */
function parseUnfixable(raw: unknown, critic: Critic, duration: number): ReviewFault[] {
  if (!Array.isArray(raw)) return [];
  const found: ReviewFault[] = [];
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry.detail !== "string" || !entry.detail.trim()) continue;
    const time = typeof entry.time === "number" && Number.isFinite(entry.time) ? entry.time : null;
    found.push({
      critic,
      time: time === null ? null : Math.min(Math.max(time, 0), duration),
      detail: entry.detail.trim().slice(0, MAX_DETAIL),
    });
  }
  return found.slice(0, MAX_CRITIC_UNFIXABLE);
}

export type CriticAnswer =
  | { verdict: "ok" | "unknown"; faults: []; unfixable: ReviewFault[] }
  | { verdict: "faults"; faults: ReviewFault[]; unfixable: ReviewFault[] };

/**
 * Parses a critic's answer. A captions fault that cites no picture or time ("seen") is discarded; when that leaves
 * no fault the verdict becomes "ok".
 */
export function parseCriticAnswer(raw: unknown, critic: Critic, duration: number): CriticAnswer {
  if (!isObject(raw)) throw new ReviewFormatError("the answer is not an object");
  const verdict = raw.verdict;
  if (verdict !== "ok" && verdict !== "faults" && verdict !== "unknown") throw new ReviewFormatError("bad verdict");
  const faults = parseFaults(raw.faults ?? [], MAX_CRITIC_FAULTS, duration);
  const unfixable = parseUnfixable(raw.unfixable, critic, duration);
  if (verdict === "faults") {
    if (!faults.length) throw new ReviewFormatError('verdict "faults" without faults');
    const kept = faults
      .filter((fault) => critic !== "captions" || fault.seen)
      .map((fault) => ({ critic, time: fault.time, detail: fault.detail }));
    if (!kept.length) return { verdict: "ok", faults: [], unfixable };
    return { verdict, faults: kept, unfixable };
  }
  if (faults.length) throw new ReviewFormatError(`verdict "${verdict}" with faults`);
  return { verdict, faults: [], unfixable };
}

export interface JudgeAnswer {
  pass: boolean;
  faults: ReviewFault[];
}

export function parseJudgeAnswer(raw: unknown, duration: number): JudgeAnswer {
  if (!isObject(raw)) throw new ReviewFormatError("the answer is not an object");
  if (typeof raw.pass !== "boolean") throw new ReviewFormatError('"pass" is not a boolean');
  const faults = parseFaults(raw.faults ?? [], MAX_JUDGE_FAULTS, duration).map((fault) => {
    if (!FAULT_CRITICS.has(fault.critic)) throw new ReviewFormatError("a fault has a bad critic");
    return {
      critic: fault.critic as ReviewCritic,
      time: fault.time,
      detail: fault.detail,
    };
  });
  if (raw.pass && faults.length) throw new ReviewFormatError('"pass" with faults');
  if (!raw.pass && !faults.length) throw new ReviewFormatError('"pass": false without faults');
  return { pass: raw.pass, faults };
}

// ---------------------------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------------------------

export interface ReviewDeps {
  /** Feature gate of the planner; without it the loop cannot change the cut and runs one round. */
  planning: boolean;
  /** `advancedRules()`. */
  rules: string;
  /** Whether the review model takes images; when false the critics get text and numbers only. */
  images: boolean;
  getProject(id: string): Promise<Project>;
  planClip(
    projectId: string,
    clipId: string,
    opts?: { faults?: ReviewFault[]; signal?: AbortSignal },
  ): Promise<{ project: Project; modelCalls: number }>;
  /** Renders the clip; the returned project holds the finished render. */
  render(projectId: string, clipId: string, signal?: AbortSignal): Promise<Project>;
  /** Quality checks of the render; null when they could not run. */
  qa(project: Project, clip: Clip, signal?: AbortSignal): Promise<ClipQa | null>;
  artefacts(project: Project, clip: Clip, qa: ClipQa | null, signal?: AbortSignal): Promise<ReviewArtefacts>;
  /** One model call of the review task; every call counts as one in `modelCalls`. */
  chat(messages: ChatMessage[], signal?: AbortSignal): Promise<unknown>;
  save(projectId: string, clipId: string, review: ClipReview): Promise<Project>;
  /** Called when a round starts, so a running job can show its round; optional for tests and the CLI. */
  round?(round: number): Promise<void>;
}

/** Asks until the answer parses, at most ATTEMPTS times. Returns null for an unusable answer. */
async function askParsed<T>(
  deps: ReviewDeps,
  messages: ChatMessage[],
  parse: (raw: unknown) => T,
  count: () => void,
  signal?: AbortSignal,
): Promise<T | null> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    try {
      count();
      return parse(await deps.chat(messages, signal));
    } catch (error) {
      // Broken or cut-off JSON and wrong shapes are asked again; transport errors and aborts end the review.
      if (!(error instanceof ReviewFormatError || error instanceof SyntaxError || error instanceof LlmTruncatedError))
        throw error;
    }
  }
  return null;
}

function mediaParts(
  art: ReviewArtefacts,
  images: boolean,
  withFaultFrames: boolean,
): { text: string; parts: ChatPart[] } {
  if (!images)
    return {
      text: "No pictures are attached: judge from the text and numbers only.",
      parts: [],
    };
  const parts: ChatPart[] = [];
  const notes: string[] = [];
  art.sheets.forEach((sheet, i) => {
    parts.push({ type: "image", path: sheet.path });
    notes.push(
      `Picture ${parts.length}: grid ${i + 1} of ${art.sheets.length} (${sheet.columns} columns x ${sheet.rows} rows, left to right, top to bottom) at output seconds ${sheet.times.map(seconds).join(", ")}. The output second of each tile is written in its top-left corner.`,
    );
  });
  if (withFaultFrames) {
    for (const frame of art.faultFrames) {
      parts.push({ type: "image", path: frame.path });
      notes.push(`Picture ${parts.length}: single frame at ${seconds(frame.time)} s, where a measured fault is.`);
    }
  }
  return { text: notes.join("\n"), parts };
}

function criticMessages(critic: Critic, art: ReviewArtefacts, images: boolean, rules: string): ChatMessage[] {
  const media = mediaParts(art, images, critic !== "story");
  const sections = [
    `Duration of the short: ${art.duration.toFixed(1)} s. Times below are seconds in the output file.`,
    media.text,
  ];
  if (critic !== "technical") sections.push(`Words as spoken (output order):\n${art.transcript}`);
  if (critic === "captions")
    sections.push(`Captions drawn (exact; output seconds):\n${formatCaptionLines(art.captions)}`);
  if (critic !== "captions") sections.push(`Measured numbers:\n${art.metrics}`);
  sections.push("Give your verdict now.");
  const text = sections.join("\n\n");
  return [
    {
      role: "system",
      content: withRules(`${CRITIC_INTRO}\n\n${RUBRICS[critic]}\n\n${CRITIC_FORMAT}`, rules),
    },
    {
      role: "user",
      content: media.parts.length ? [{ type: "text", text }, ...media.parts] : text,
    },
  ];
}

function judgeMessages(
  results: { critic: Critic; answer: CriticAnswer | null }[],
  art: ReviewArtefacts,
  rules: string,
): ChatMessage[] {
  const findings = results.map(({ critic, answer }) => {
    if (!answer) return `${critic} critic: no usable answer.`;
    if (answer.verdict !== "faults") return `${critic} critic: ${answer.verdict}.`;
    return `${critic} critic:\n${answer.faults.map((fault) => `- ${fault.time === null ? "" : `[${seconds(fault.time)} s] `}${fault.detail}`).join("\n")}`;
  });
  const text = [
    `Duration of the short: ${art.duration.toFixed(1)} s.`,
    `Findings of the critics:\n${findings.join("\n")}`,
    `Captions drawn (exact; output seconds):\n${formatCaptionLines(art.captions)}`,
    `Measured numbers and quality checks:\n${art.metrics}`,
    "Give your decision now.",
  ].join("\n\n");
  return [
    {
      role: "system",
      content: withRules(`${JUDGE_INTRO}\n\n${JUDGE_FORMAT}`, rules),
    },
    { role: "user", content: text },
  ];
}

const sameFault = (a: ReviewFault, b: ReviewFault) =>
  a.critic === b.critic &&
  (a.time === null || b.time === null ? a.time === b.time : Math.abs(a.time - b.time) < SAME_FAULT);

/** Measured faults an edit can fix, as review faults. */
function fixableQaFaults(qa: ClipQa | null): ReviewFault[] {
  return (qa?.faults ?? [])
    .filter((fault) => !NOT_FIXABLE_BY_EDIT.has(fault.check))
    .map((fault) => ({
      critic: "qa",
      time: fault.time,
      detail: faultText(fault.check, null, fault.detail),
    }));
}

const findClip = (project: Project, clipId: string): Clip => {
  const clip = project.clips.find((candidate) => candidate.id === clipId);
  if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
  return clip;
};

/** Stores the verdict on the clip. A later render or plan change makes it stale; `renderedAt` says which render it is about. */
export function saveReview(projectId: string, clipId: string, review: ClipReview): Promise<Project> {
  return updateProject(projectId, (project) => {
    findClip(project, clipId).review = review;
  });
}

/**
 * The loop. Never holds the project's busy lock itself: `planClip` and `render` take it for their own work.
 * `signal` aborts it between and inside steps; nothing is stored then.
 */
export async function runReview(
  deps: ReviewDeps,
  projectId: string,
  clipId: string,
  signal?: AbortSignal,
): Promise<Project> {
  let modelCalls = 0;
  const count = () => void modelCalls++;
  let project = await deps.getProject(projectId);
  let clip = findClip(project, clipId);

  // A clip with an empty timeline gets a plan first, so the critics judge the planned cut. A clip whose timeline was
  // edited by hand (items or a teaser, no beats) is reviewed as it is: planning replaces every item, so neither the
  // first plan nor a fix round may run. That review is one round and says so.
  const { beats, items, teaser } = clip.timeline;
  const handEdited = !beats?.length && (items.length > 0 || teaser !== null);
  const planning = deps.planning && !handEdited;
  let rendered = clip.render.status === "done" && Boolean(clip.render.file) && Boolean(clip.render.renderedAt);
  if (planning && !beats?.length) {
    const planned = await deps.planClip(projectId, clipId, { signal });
    modelCalls += planned.modelCalls;
    project = planned.project;
    rendered = false;
  }
  const handEditedNote: ReviewFault[] =
    deps.planning && handEdited ? [{ critic: "qa", time: null, detail: HAND_EDITED }] : [];

  let rounds = 0;
  let faults: ReviewFault[] = [];
  let unfixable: ReviewFault[] = [];
  let pass = false;
  let previousCount = Infinity;
  for (;;) {
    signal?.throwIfAborted();
    if (!rendered) project = await deps.render(projectId, clipId, signal);
    clip = findClip(project, clipId);
    if (clip.render.status !== "done" || !clip.render.file || !clip.render.renderedAt) {
      throw new ConflictError("The clip has no finished render to review");
    }
    rounds++;
    await deps.round?.(rounds);

    const qa = await deps.qa(project, clip, signal);
    const art = await deps.artefacts(project, clip, qa, signal);
    let verdict: RoundVerdict;
    try {
      verdict = await judgeRound(deps, art, qa, count, signal);
    } finally {
      await art.cleanup();
    }
    pass = verdict.pass;
    faults = verdict.faults;
    unfixable = [...handEditedNote, ...verdict.unfixable];

    // Only fixable faults go back to the planner; "unfixable" notes are stored and shown, and never block a pass.
    const actionable = faults.filter((fault) => !fault.detail.startsWith(UNUSABLE));
    const falling = faults.length < previousCount;
    previousCount = faults.length;
    // Stop on a pass, at the round limit, when the cut cannot change, or when the last round fixed nothing.
    if (pass || rounds >= MAX_REVIEW_ROUNDS || !planning || !actionable.length || !falling) break;

    const planned = await deps.planClip(projectId, clipId, {
      faults: actionable,
      signal,
    });
    modelCalls += planned.modelCalls;
    project = planned.project;
    rendered = false;
  }

  const reviewedClip = findClip(project, clipId);
  return deps.save(projectId, clipId, {
    status: pass ? "passed" : "needs-review",
    rounds,
    modelCalls,
    faults: pass ? [] : faults,
    ...(unfixable.length ? { unfixable } : {}),
    reviewedAt: new Date().toISOString(),
    renderedAt: reviewedClip.render.renderedAt!,
  });
}

interface RoundVerdict {
  pass: boolean;
  faults: ReviewFault[];
  /** Problems the critics found that no lever can fix; not part of the pass decision. */
  unfixable: ReviewFault[];
}

/** Drops the faults of a critic's answer that the caption list contradicts; "ok" when none is left. */
function dropContradicted(answer: CriticAnswer, lines: CaptionLine[] | null): CriticAnswer {
  if (answer.verdict !== "faults") return answer;
  const kept = answer.faults.filter((fault) => !contradictsCaptions(fault, lines));
  if (kept.length === answer.faults.length) return answer;
  console.warn(
    `Review: dropped ${answer.faults.length - kept.length} caption claim(s) the drawn captions contradict: ${answer.faults
      .filter((fault) => !kept.includes(fault))
      .map((fault) => fault.detail)
      .join(" | ")}`,
  );
  return kept.length
    ? { verdict: "faults", faults: kept, unfixable: answer.unfixable }
    : { verdict: "ok", faults: [], unfixable: answer.unfixable };
}

/** Three critics in parallel, then the judge, and the measured faults on top. */
async function judgeRound(
  deps: ReviewDeps,
  art: ReviewArtefacts,
  qa: ClipQa | null,
  count: () => void,
  signal?: AbortSignal,
): Promise<RoundVerdict> {
  const results = await Promise.all(
    CRITICS.map(async (critic) => {
      const answer = await askParsed(
        deps,
        criticMessages(critic, art, deps.images, deps.rules),
        (raw) => parseCriticAnswer(raw, critic, art.duration),
        count,
        signal,
      );
      return { critic, answer: answer ? dropContradicted(answer, art.captions) : null };
    }),
  );
  const blockers: ReviewFault[] = results
    .filter((result) => !result.answer)
    .map((result) => ({
      critic: result.critic,
      time: null,
      detail: `${UNUSABLE}the ${result.critic} critic did not return a usable verdict, so this part was not reviewed.`,
    }));
  const criticFaults = results.flatMap((result) => result.answer?.faults ?? []);
  const unfixable = results
    .flatMap((result) => result.answer?.unfixable ?? [])
    .filter(
      (note, i, all) =>
        all.findIndex(
          (other) => other.critic === note.critic && other.time === note.time && other.detail === note.detail,
        ) === i,
    )
    .slice(0, MAX_UNFIXABLE);
  const measured = fixableQaFaults(qa);

  const judged = await askParsed(
    deps,
    judgeMessages(results, art, deps.rules),
    (raw) => parseJudgeAnswer(raw, art.duration),
    count,
    signal,
  );
  // Without a judge the critics' findings stand as they are.
  const base = judged ? judged.faults.filter((fault) => !contradictsCaptions(fault, art.captions)) : criticFaults;
  const faults = [...base];
  for (const fault of measured) if (!faults.some((other) => sameFault(other, fault))) faults.push(fault);
  return {
    pass: faults.length === 0 && blockers.length === 0,
    faults: [...faults, ...blockers],
    unfixable,
  };
}

// ---------------------------------------------------------------------------------------------
// Real collaborators
// ---------------------------------------------------------------------------------------------

/** The messages of an image call as text only: parts become their text, pictures become a note. */
function stripImages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (typeof message.content === "string") return message;
    const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return {
      role: message.role,
      content: `${text}\n\n(The pictures could not be attached: judge from the text and numbers only.)`,
    };
  });
}

async function readWords(path: string): Promise<Word[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) return [];
  return ((await file.json()) as Transcript).segments.flatMap((segment) => segment.words);
}

async function libraryDuration(file: string | null, what: string): Promise<number> {
  return file ? (await probeMedia(await requireLibraryFile(LIBRARY_DIR, file, what))).duration : 0;
}

async function bookendDurations(clip: Clip): Promise<{ introDuration: number; outroDuration: number }> {
  return {
    introDuration: await libraryDuration(clip.settings.intro, "The intro"),
    outroDuration: await libraryDuration(clip.settings.outro, "The outro"),
  };
}

function defaultDeps(advanced: boolean, projectId: string, clipId: string): ReviewDeps {
  const images = llmSupportsImages("review");
  return {
    planning: advancedOn("storyPlan", advanced),
    rules: advancedRules(advanced),
    images,
    getProject,
    planClip: (id, clipId, opts) => planClip(id, clipId, { ...opts, force: advanced }),
    render: (id, clipId, signal) => renderProjectClip(id, clipId, signal, { advanced }),
    // Only a queued review job has a marker to update; `clip review` from the CLI has none.
    async round(round) {
      await updateProject(projectId, (project) => {
        const clip = findClip(project, clipId);
        if (clip.reviewJob) clip.reviewJob = { status: "running", round };
      });
    },
    async qa(project, clip, signal) {
      // The render already measured itself when the quality-checks feature is on; the numbers are needed here
      // either way, so a missing or stale report is measured now.
      if (clip.qa && clip.qa.renderedAt === clip.render.renderedAt) return clip.qa;
      const paths = projectPaths(project.id);
      try {
        return await qaClip(
          {
            path: join(paths.clipsDir, clip.render.file!),
            clip,
            words: await readWords(paths.transcript),
            libraryDir: LIBRARY_DIR,
            target: advancedLoudnessTarget(),
            renderedAt: clip.render.renderedAt!,
          },
          signal,
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn(`Quality checks failed during review: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },
    async artefacts(project, clip, qa, signal) {
      const paths = projectPaths(project.id);
      const path = join(paths.clipsDir, clip.render.file!);
      const map = buildTimeMap(clip, await bookendDurations(clip));
      const allWords = await readWords(paths.transcript);
      const words = spokenWords(allWords, map.segments);
      const outDir = await mkdtemp(join(tmpdir(), "gclip-review-"));
      const cleanup = () => rm(outDir, { recursive: true, force: true });
      try {
        const columns = 3;
        const rows = 4;
        const sheets = images
          ? await makeContactSheets(
              path,
              {
                outDir,
                columns,
                rows,
                faultTimes: (qa?.faults ?? []).flatMap((fault) => (fault.time === null ? [] : [fault.time])),
              },
              signal,
            )
          : { duration: map.duration, sheets: [], faultFrames: [] };
        return {
          duration: map.duration,
          sheets: sheets.sheets,
          faultFrames: sheets.faultFrames,
          transcript: formatSpoken(words),
          captions: captionLines(clip, allWords, map),
          metrics: formatMetrics(map.duration, words, qa),
          cleanup,
        };
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
    async chat(messages, signal) {
      try {
        return await chatJson("review", messages, signal);
      } catch (error) {
        if (!(error instanceof LlmImagesUnsupportedError)) throw error;
        return chatJson("review", stripImages(messages), signal);
      }
    },
    save: saveReview,
  };
}

/** `project:clip` of reviews in flight in this process. */
const reviewing = new Set<string>();

/**
 * Plans (when the clip has no plan), renders, checks and reviews a clip until it passes or the limits are hit, and
 * stores `clip.review`. Needs the review feature (or `advanced` forcing Advanced mode for this run) and an AI.
 */
export async function reviewClip(
  projectId: string,
  clipId: string,
  opts: { signal?: AbortSignal; advanced?: boolean } = {},
): Promise<Project> {
  if (!advancedOn("review", opts.advanced)) {
    throw new ValidationError("The review needs Advanced mode with the review feature on and an AI set up");
  }
  if (!llmConfigured()) throw new ValidationError("The review needs an AI: open Settings and choose one");
  findClip(await getProject(projectId), clipId);
  const key = `${projectId}:${clipId}`;
  if (reviewing.has(key)) throw new ConflictError("This clip is already being reviewed");
  reviewing.add(key);
  try {
    return await runReview(defaultDeps(opts.advanced ?? false, projectId, clipId), projectId, clipId, opts.signal);
  } finally {
    reviewing.delete(key);
  }
}
