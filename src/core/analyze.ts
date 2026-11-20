import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SourceEvents } from "../shared/types";
import { BIN, type ProjectPaths } from "./config";
import { run } from "./exec";

/*
 * Source events (Advanced mode, "events" feature): one ffmpeg pass over the source that prints frame metadata,
 * parsed here into impacts ("a jolt and a thud"), quiet stretches and frozen pictures.
 *
 * Thresholds below were tuned by hand on three real streams (1920x1080, 60 fps), ten minutes each, by listing the
 * detected impacts and looking at frames around a sample of them (counts are impacts / quiet / frozen):
 *   8rjhub6stq (Nusantara Fighter, 0:10:00-0:20:00): 12 / 12 / 12
 *   ea29pfk32u (Windah stream,    0:50:00-1:00:00):  3 / 2 / 8
 *   3a2nn7oww9 (MLBB mabar,       0:30:00-0:40:00):  0 / 165 / 0
 * Looser values (10 dB rise, -40 dB floor, no baseline floor) gave 18 / 4 / 1 impacts, several of them rises out of
 * silence; a 15 dB rise gave 10 / 2 / 0.
 * The impacts it finds are screen cuts and hits with a bass sting or thud, not only crashes; that is what the
 * numbers can tell apart, and the AI reading the marks decides what a moment means.
 */

/** Low-band window: each astats RMS value covers this many seconds of audio. */
const WINDOW_SECONDS = 0.05;
/** The thud band: below most speech and music melody, where hits and explosions carry their energy. */
const LOW_BAND_HZ = { high: 40, low: 120 };
/** Sample rate the audio is reduced to before the low-band filters; 4 kHz is plenty for a 120 Hz band. */
const ANALYSIS_AUDIO_HZ = 4000;
/** Video is analysed at this rate and width: scene-change scores do not need more, and decoding dominates the cost. */
const ANALYSIS_FPS = 10;
const ANALYSIS_WIDTH = 320;

/** Silence: below this level for at least this long (ffmpeg silencedetect `n` and `d`). */
const QUIET_NOISE_DB = -35;
const QUIET_MIN_SECONDS = 0.6;
/** Frozen picture: motion below this (ffmpeg freezedetect `n`) for at least this long. */
const FROZEN_NOISE = 0.001;
const FROZEN_MIN_SECONDS = 0.6;

/** The bass level must rise this far above the level of the second before it (dB). */
const ONSET_RISE_DB = 12;
/** ... and reach at least this level, so a rise from -80 to -70 dB is not a thud. */
const ONSET_MIN_DB = -35;
/** The reference level of the previous second is never taken below this, so a rise out of silence is capped. */
const ONSET_BASELINE_FLOOR_DB = -50;
const ONSET_BASELINE_WINDOWS = 20;
/** The reference level stops this many windows before the onset, so the onset's own ramp does not raise it. */
const ONSET_BASELINE_GAP_WINDOWS = 2;
/** scdet score (0..100) at or above which a frame counts as a visual jolt. */
const JOLT_SCORE = 8;
/** A jolt and an onset this close (seconds) are one impact. */
const COINCIDE_SECONDS = 0.25;
/** Impacts closer than this (seconds) are one; the strongest stays. */
const IMPACT_MIN_GAP_SECONDS = 1.5;
/** Strength is half bass rise and half jolt, each saturating at these values. */
const STRENGTH_RISE_DB = 40;
const STRENGTH_SCORE = 40;

/** One frame of `metadata=mode=print` / `ametadata=mode=print` output: its time and `key=value` pairs. */
export interface MetadataFrame {
  time: number;
  values: Record<string, string>;
}

/** Parse the text that `metadata=mode=print` writes: a `frame:N pts:P pts_time:T` header, then `key=value` lines. */
export function parseMetadata(text: string): MetadataFrame[] {
  const frames: MetadataFrame[] = [];
  let current: MetadataFrame | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const header = /^frame:\d+\s+pts:\S+\s+pts_time:(\S+)$/.exec(line);
    if (header) {
      const time = Number(header[1]);
      current = Number.isFinite(time) ? { time, values: {} } : null;
      if (current) frames.push(current);
      continue;
    }
    const split = line.indexOf("=");
    if (current && split > 0) current.values[line.slice(0, split)] = line.slice(split + 1);
  }
  return frames;
}

function numberOf(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Start/end pairs from frames that carry `startKey` / `endKey`; a start without an end runs to `duration`. */
function rangesFrom(
  frames: MetadataFrame[],
  startKey: RegExp,
  endKey: RegExp,
  duration: number,
): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  let open: number | null = null;
  for (const frame of frames) {
    for (const [key, value] of Object.entries(frame.values)) {
      const at = numberOf(value);
      if (at === null) continue;
      if (startKey.test(key)) open = Math.max(0, at);
      else if (endKey.test(key) && open !== null) {
        if (at > open) ranges.push({ start: open, end: Math.min(at, duration) });
        open = null;
      }
    }
  }
  if (open !== null && duration > open) ranges.push({ start: open, end: duration });
  return ranges;
}

const BASS_KEY = "lavfi.astats.Overall.RMS_level";
const JOLT_KEY = "lavfi.scd.score";

/** Impacts: a bass onset and a visual jolt at the same moment. */
function findImpacts(bass: MetadataFrame[], video: MetadataFrame[]): SourceEvents["impacts"] {
  const levels = bass.map((frame) => {
    const db = numberOf(frame.values[BASS_KEY]);
    // astats prints "-inf" for digital silence.
    return db === null ? -80 : Math.max(-80, db);
  });
  const jolts = video
    .map((frame) => ({ time: frame.time, score: numberOf(frame.values[JOLT_KEY]) ?? 0 }))
    .filter((jolt) => jolt.score >= JOLT_SCORE);
  if (!jolts.length) return [];

  const found: { time: number; strength: number }[] = [];
  let firstJolt = 0;
  for (let i = ONSET_BASELINE_WINDOWS; i < levels.length; i++) {
    const level = levels[i]!;
    if (level < ONSET_MIN_DB || level < levels[i - 1]! || level < (levels[i + 1] ?? -Infinity)) continue;
    const reference = Math.max(
      ONSET_BASELINE_FLOOR_DB,
      median(levels.slice(i - ONSET_BASELINE_WINDOWS, i - ONSET_BASELINE_GAP_WINDOWS)),
    );
    const rise = level - reference;
    if (rise < ONSET_RISE_DB) continue;
    const time = bass[i]!.time;
    while (firstJolt < jolts.length && jolts[firstJolt]!.time < time - COINCIDE_SECONDS) firstJolt++;
    let score = 0;
    for (let j = firstJolt; j < jolts.length && jolts[j]!.time <= time + COINCIDE_SECONDS; j++) {
      score = Math.max(score, jolts[j]!.score);
    }
    if (score === 0) continue;
    found.push({ time, strength: 0.5 * clamp01(rise / STRENGTH_RISE_DB) + 0.5 * clamp01(score / STRENGTH_SCORE) });
  }

  const kept: typeof found = [];
  for (const impact of [...found].sort((a, b) => b.strength - a.strength)) {
    if (kept.every((other) => Math.abs(other.time - impact.time) >= IMPACT_MIN_GAP_SECONDS)) kept.push(impact);
  }
  return kept
    .sort((a, b) => a.time - b.time)
    .map((impact) => ({ time: impact.time, strength: Math.round(impact.strength * 100) / 100 }));
}

/**
 * Events from the metadata the analysis pass printed. `bass` holds the low-band `astats` frames, `silence` the
 * `silencedetect` frames and `video` the `scdet` + `freezedetect` frames; times are source seconds.
 */
export function eventsFromMetadata(
  input: { bass: MetadataFrame[]; silence: MetadataFrame[]; video: MetadataFrame[] },
  duration: number,
): SourceEvents {
  return {
    impacts: findImpacts(input.bass, input.video),
    quiet: rangesFrom(input.silence, /^lavfi\.silence_start(\.\d+)?$/, /^lavfi\.silence_end(\.\d+)?$/, duration),
    frozen: rangesFrom(
      input.video,
      /^lavfi\.freezedetect\.freeze_start$/,
      /^lavfi\.freezedetect\.freeze_end$/,
      duration,
    ),
  };
}

/** The filter graph of the pass. Each print goes to its own file in the working directory (see `analyzeEvents`). */
function analysisGraph(hasAudio: boolean): string {
  const video =
    `[0:v:0]fps=${ANALYSIS_FPS},scale=${ANALYSIS_WIDTH}:-2:flags=fast_bilinear,scdet=t=${JOLT_SCORE}:s=0,` +
    `freezedetect=n=${FROZEN_NOISE}:d=${FROZEN_MIN_SECONDS},metadata=mode=print:file=video.txt[v]`;
  if (!hasAudio) return video;
  const samples = Math.round(ANALYSIS_AUDIO_HZ * WINDOW_SECONDS);
  const audio = [
    `[0:a:0]aformat=channel_layouts=mono,aresample=8000,asplit=2[quiet][bass]`,
    // 100 ms frames are enough for silencedetect and keep its printed output small.
    `[quiet]asetnsamples=n=800:p=0,silencedetect=n=${QUIET_NOISE_DB}dB:d=${QUIET_MIN_SECONDS},ametadata=mode=print:file=silence.txt,anullsink`,
    `[bass]aresample=${ANALYSIS_AUDIO_HZ},asetnsamples=n=${samples}:p=0,highpass=f=${LOW_BAND_HZ.high},lowpass=f=${LOW_BAND_HZ.low},` +
      `astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,` +
      `ametadata=mode=print:key=${BASS_KEY}:file=bass.txt[a]`,
  ];
  return [video, ...audio].join(";");
}

async function hasAudioStream(path: string, signal?: AbortSignal): Promise<boolean> {
  const { stdout } = await run(
    BIN.ffprobe,
    ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", path],
    { signal },
  );
  return stdout.trim() !== "";
}

async function readOptional(path: string): Promise<string> {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : "";
}

/**
 * One ffmpeg pass over the source. Roughly 40x real time on a 1080p60 stream (a 90 minute stream takes a couple of
 * minutes), because video is reduced to 10 fps and 320 px before the frame metrics run.
 * `report` gets 0..1 while it runs. Rejects with the signal's reason when aborted.
 */
export async function analyzeEvents(
  sourcePath: string,
  duration: number,
  report?: (progress: number) => void,
  signal?: AbortSignal,
): Promise<SourceEvents> {
  signal?.throwIfAborted();
  const hasAudio = await hasAudioStream(sourcePath, signal);
  // The printed metadata of different filters must not share one stream (their writes interleave mid-line),
  // so each print writes its own file in a scratch directory that is the ffmpeg working directory.
  const dir = await mkdtemp(join(tmpdir(), "gclip-events-"));
  try {
    const args = [
      "-v",
      "error",
      "-nostdin",
      "-nostats",
      "-progress",
      "pipe:1",
      "-i",
      sourcePath,
      "-filter_complex",
      analysisGraph(hasAudio),
      "-map",
      "[v]",
      "-f",
      "null",
      "-",
    ];
    if (hasAudio) args.push("-map", "[a]", "-f", "null", "-");

    let reported = 0;
    await run(BIN.ffmpeg, args, {
      cwd: dir,
      signal,
      onStdout: (line) => {
        const match = /^out_time_us=(\d+)$/.exec(line);
        if (!match || !report || duration <= 0) return;
        const progress = Math.min(0.99, Number(match[1]) / 1e6 / duration);
        if (progress - reported >= 0.01) {
          reported = progress;
          report(progress);
        }
      },
    });
    report?.(1);

    const [video, silence, bass] = await Promise.all([
      readOptional(join(dir, "video.txt")),
      readOptional(join(dir, "silence.txt")),
      readOptional(join(dir, "bass.txt")),
    ]);
    return eventsFromMetadata(
      { bass: parseMetadata(bass), silence: parseMetadata(silence), video: parseMetadata(video) },
      duration,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function isTimeRange(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { start, end } = value as Record<string, unknown>;
  return typeof start === "number" && typeof end === "number" && Number.isFinite(start) && Number.isFinite(end);
}

function isImpact(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { time, strength } = value as Record<string, unknown>;
  return typeof time === "number" && typeof strength === "number" && Number.isFinite(time) && Number.isFinite(strength);
}

/** Loose shape check of a stored events.json. */
function isSourceEvents(value: unknown): value is SourceEvents {
  if (typeof value !== "object" || value === null) return false;
  const { impacts, quiet, frozen } = value as Record<string, unknown>;
  return (
    Array.isArray(impacts) &&
    impacts.every(isImpact) &&
    Array.isArray(quiet) &&
    quiet.every(isTimeRange) &&
    Array.isArray(frozen) &&
    frozen.every(isTimeRange)
  );
}

/** events.json when it exists and has the right shape; otherwise analyze the source and write it. */
export async function loadOrAnalyzeEvents(
  paths: ProjectPaths,
  duration: number,
  report?: (progress: number) => void,
  signal?: AbortSignal,
): Promise<SourceEvents> {
  const file = Bun.file(paths.events);
  if (await file.exists()) {
    try {
      const stored: unknown = await file.json();
      if (isSourceEvents(stored)) return stored;
    } catch {
      // Unreadable or half-written: analyze again below.
    }
  }
  const events = await analyzeEvents(paths.source, duration, report, signal);
  await Bun.write(paths.events, JSON.stringify(events));
  return events;
}

/** Impacts of the source that fall inside [from, to]. */
export function impactsIn(events: SourceEvents, from: number, to: number): number {
  let count = 0;
  for (const impact of events.impacts) if (impact.time >= from && impact.time <= to) count++;
  return count;
}

/** Share (0..1) of [from, to] that lies inside quiet stretches. */
export function quietShare(events: SourceEvents, from: number, to: number): number {
  const span = to - from;
  if (!(span > 0)) return 0;
  let covered = 0;
  for (const range of events.quiet) {
    covered += Math.max(0, Math.min(range.end, to) - Math.max(range.start, from));
  }
  return Math.min(1, covered / span);
}

/** `IMPACT` (`IMPACT xN` for several) when the range holds an impact; null otherwise. */
export function impactLabel(events: SourceEvents | null | undefined, from: number, to: number): string | null {
  if (!events) return null;
  const count = impactsIn(events, from, to);
  return count === 0 ? null : count === 1 ? "IMPACT" : `IMPACT x${count}`;
}
