/**
 * Mouth movement in the facecam, used to tell which anonymous voice belongs to the streamer.
 *
 * MediaPipe Face Landmarker (the `jawOpen` blendshape) has no Node/Bun build; its tasks-vision package needs a
 * browser or WebGL context. The YuNet face detector `webcam.ts` already runs through onnxruntime-node also
 * returns five landmarks, two of them mouth corners, so the mouth box comes from there. The signal is the frame
 * difference inside that box, minus the frame difference of a patch of forehead (head motion and video noise
 * move both, speech moves only the mouth). It is cheap and coarse: it says "this face talks while that voice
 * speaks", which is all the streamer pick needs.
 */
import * as ort from "onnxruntime-node";

import type { Rect } from "../shared/types";
import { BIN, MODELS } from "./config";

/** Frames per second of the diff stream; a syllable lasts about 0.2 s, so this still sees mouth opening and closing. */
const FPS = 10;
const NET = 640;
const FACE_SCORE_MIN = 0.5;
/** Windows are decoded this many at a time. */
const CONCURRENCY = 3;

export interface Window {
  start: number;
  end: number;
}

/** Mouth activity at one moment: `time` is source seconds, `activity` is grey levels (0..255) of extra motion. */
export interface MouthSample {
  time: number;
  activity: number;
}

interface Point {
  x: number;
  y: number;
}

interface FaceMarks {
  score: number;
  rightEye: Point;
  leftEye: Point;
  rightMouth: Point;
  leftMouth: Point;
}

type Session = ort.InferenceSession;

let sessionPromise: Promise<Session> | undefined;

function getSession(): Promise<Session> {
  sessionPromise ??= (async () => {
    if (!(await Bun.file(MODELS.face.path).exists())) {
      throw new Error(`Face model not found at ${MODELS.face.path}. Run \`bun run setup\` to download it.`);
    }
    return ort.InferenceSession.create(MODELS.face.path);
  })();
  sessionPromise.catch(() => {
    sessionPromise = undefined;
  });
  return sessionPromise;
}

async function ffmpegBytes(args: string[], signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const proc = Bun.spawn([BIN.ffmpeg, "-v", "error", "-nostdin", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const onAbort = () => proc.kill();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).bytes(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code}: ${err.trim().split("\n").slice(-4).join("\n")}`);
    return out;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** The webcam crop scaled so its longer side is NET px (even sides, so every pixel format is happy). */
function cropGeometry(rect: Rect): { filter: string; width: number; height: number } {
  const scale = NET / Math.max(rect.w, rect.h);
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  const width = Math.min(NET, even(rect.w * scale));
  const height = Math.min(NET, even(rect.h * scale));
  const filter = `crop=${Math.round(rect.w)}:${Math.round(rect.h)}:${Math.round(rect.x)}:${Math.round(rect.y)},scale=${width}:${height}`;
  return { filter, width, height };
}

/** The face in an RGB frame padded to NET x NET (top-left aligned), or null when YuNet finds none. */
async function detectMarks(session: Session, rgb: Uint8Array): Promise<FaceMarks | null> {
  const plane = NET * NET;
  const input = new Float32Array(3 * plane);
  // YuNet wants BGR planes, values 0..255.
  for (let i = 0; i < plane; i++) {
    input[i] = rgb[i * 3 + 2]!;
    input[plane + i] = rgb[i * 3 + 1]!;
    input[2 * plane + i] = rgb[i * 3]!;
  }
  const out = await session.run({ input: new ort.Tensor("float32", input, [1, 3, NET, NET]) });
  let best: FaceMarks | null = null;
  for (const stride of [8, 16, 32]) {
    const cls = out[`cls_${stride}`]!.data as Float32Array;
    const obj = out[`obj_${stride}`]!.data as Float32Array;
    const kps = out[`kps_${stride}`]!.data as Float32Array;
    const cols = NET / stride;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i]!)) * Math.min(1, Math.max(0, obj[i]!)));
      if (score < FACE_SCORE_MIN || (best && score <= best.score)) continue;
      const col = i % cols;
      const row = Math.floor(i / cols);
      const at = (n: number): Point => ({
        x: (col + kps[i * 10 + n * 2]!) * stride,
        y: (row + kps[i * 10 + n * 2 + 1]!) * stride,
      });
      best = { score, rightEye: at(0), leftEye: at(1), rightMouth: at(3), leftMouth: at(4) };
    }
  }
  return best;
}

interface Roi {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function clampRoi(roi: Roi, width: number, height: number): Roi {
  return {
    x0: Math.max(0, Math.floor(roi.x0)),
    y0: Math.max(0, Math.floor(roi.y0)),
    x1: Math.min(width, Math.ceil(roi.x1)),
    y1: Math.min(height, Math.ceil(roi.y1)),
  };
}

/** The mouth, and a forehead patch that carries the motion that is not speech. */
export function faceRegions(
  marks: FaceMarks,
  width: number,
  height: number,
): { mouth: Roi; reference: Roi | null } | null {
  const mouthWidth = Math.hypot(marks.leftMouth.x - marks.rightMouth.x, marks.leftMouth.y - marks.rightMouth.y);
  const eyeWidth = Math.hypot(marks.leftEye.x - marks.rightEye.x, marks.leftEye.y - marks.rightEye.y);
  if (mouthWidth < 4 || eyeWidth < 4) return null;
  const mx = (marks.leftMouth.x + marks.rightMouth.x) / 2;
  const my = (marks.leftMouth.y + marks.rightMouth.y) / 2;
  const mouth = clampRoi(
    { x0: mx - 0.7 * mouthWidth, x1: mx + 0.7 * mouthWidth, y0: my - 0.45 * mouthWidth, y1: my + 0.75 * mouthWidth },
    width,
    height,
  );
  if (mouth.x1 - mouth.x0 < 4 || mouth.y1 - mouth.y0 < 4) return null;
  const ex = (marks.leftEye.x + marks.rightEye.x) / 2;
  const ey = (marks.leftEye.y + marks.rightEye.y) / 2;
  const reference = clampRoi(
    { x0: ex - 0.7 * eyeWidth, x1: ex + 0.7 * eyeWidth, y0: ey - 1.0 * eyeWidth, y1: ey - 0.35 * eyeWidth },
    width,
    height,
  );
  const usable = reference.x1 - reference.x0 >= 4 && reference.y1 - reference.y0 >= 4;
  return { mouth, reference: usable ? reference : null };
}

/** Mean absolute grey-level difference of two frames inside `roi`. */
function meanDiff(a: Uint8Array, b: Uint8Array, width: number, roi: Roi): number {
  let sum = 0;
  for (let y = roi.y0; y < roi.y1; y++) {
    const row = y * width;
    for (let x = roi.x0; x < roi.x1; x++) sum += Math.abs(a[row + x]! - b[row + x]!);
  }
  return sum / ((roi.x1 - roi.x0) * (roi.y1 - roi.y0));
}

async function sampleWindow(
  session: Session,
  sourcePath: string,
  rect: Rect,
  window: Window,
  signal?: AbortSignal,
): Promise<MouthSample[]> {
  const { filter, width, height } = cropGeometry(rect);
  const duration = window.end - window.start;
  const middle = window.start + duration / 2;
  const rgb = await ffmpegBytes(
    [
      "-ss",
      middle.toFixed(3),
      "-i",
      sourcePath,
      "-frames:v",
      "1",
      "-vf",
      `${filter},pad=${NET}:${NET}:0:0:color=black`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ],
    signal,
  );
  if (rgb.length !== NET * NET * 3) return [];
  const marks = await detectMarks(session, rgb);
  const regions = marks ? faceRegions(marks, width, height) : null;
  if (!regions) return [];

  const gray = await ffmpegBytes(
    [
      "-ss",
      window.start.toFixed(3),
      "-t",
      duration.toFixed(3),
      "-i",
      sourcePath,
      "-vf",
      `fps=${FPS},${filter}`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "gray",
      "-",
    ],
    signal,
  );
  const frameSize = width * height;
  const frames = Math.floor(gray.length / frameSize);
  const samples: MouthSample[] = [];
  for (let k = 1; k < frames; k++) {
    const previous = gray.subarray((k - 1) * frameSize, k * frameSize);
    const current = gray.subarray(k * frameSize, (k + 1) * frameSize);
    const mouth = meanDiff(previous, current, width, regions.mouth);
    const reference = regions.reference ? meanDiff(previous, current, width, regions.reference) : 0;
    samples.push({ time: window.start + (k - 0.5) / FPS, activity: Math.max(0, mouth - reference) });
  }
  return samples;
}

/**
 * Mouth activity of the face inside `webcam` (source pixels) during each window, sorted by time. A window where
 * no face is found yields nothing. Throws when the face model or ffmpeg is unavailable.
 */
export async function sampleMouth(
  sourcePath: string,
  webcam: Rect,
  windows: Window[],
  signal?: AbortSignal,
): Promise<MouthSample[]> {
  const session = await getSession();
  const results: MouthSample[][] = new Array(windows.length);
  // The first failure stops the other workers (and their ffmpeg children) instead of letting them run on.
  const stop = new AbortController();
  const inner = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let next = 0;
  const worker = async () => {
    try {
      for (let index = next++; index < windows.length && !inner.aborted; index = next++) {
        results[index] = await sampleWindow(session, sourcePath, webcam, windows[index]!, inner);
      }
    } catch (error) {
      stop.abort(error);
      throw error;
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, windows.length) }, worker));
  signal?.throwIfAborted();
  // Workers stopped by the first failure reject with that same error, so any rejection is the cause.
  const failed = settled.find((outcome) => outcome.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  return results.flat().toSorted((a, b) => a.time - b.time);
}

export interface Turn {
  start: number;
  end: number;
  speaker: number;
}

/** Longest stretch of one turn that is analysed. */
const MAX_WINDOW_SECONDS = 6;
const MIN_TURN_SECONDS = 0.6;
/** Video seconds decoded for the voices of one run, shared by the main speakers (at least `MIN_SPEAKER_BUDGET_SECONDS` each). */
const SPEECH_BUDGET_SECONDS = 150;
const MIN_SPEAKER_BUDGET_SECONDS = 20;
const SILENCE_WINDOWS = 6;
const SILENCE_WINDOW_SECONDS = 3;
const MIN_SILENCE_SECONDS = 1.5;
/** More voices than this are noise in the diarization; the rest are not probed. */
const MAX_PROBED_SPEAKERS = 8;

function evenly<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, k) => items[Math.floor(((k + 0.5) * items.length) / count)]!);
}

/**
 * Stretches of the video worth decoding: solo speech of each of the main speakers (spread over the whole
 * recording, within a fixed budget) and some pauses nobody speaks in, as the baseline.
 */
export function mouthWindows(turns: Turn[]): Window[] {
  const sorted = turns.toSorted((a, b) => a.start - b.start);
  const talk = new Map<number, number>();
  for (const turn of sorted) talk.set(turn.speaker, (talk.get(turn.speaker) ?? 0) + turn.end - turn.start);
  const main = [...talk.entries()]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, MAX_PROBED_SPEAKERS)
    .map(([speaker]) => speaker);
  const budget = Math.max(MIN_SPEAKER_BUDGET_SECONDS, SPEECH_BUDGET_SECONDS / Math.max(1, main.length));

  // reach[i]: the latest end among turns 0..i, so an overlap scan can stop once nothing earlier can still reach.
  const reach: number[] = [];
  let latest = -Infinity;
  for (const turn of sorted) reach.push((latest = Math.max(latest, turn.end)));
  const overlapsOther = (index: number): boolean => {
    const turn = sorted[index]!;
    for (let i = index - 1; i >= 0 && reach[i]! > turn.start; i--) {
      if (sorted[i]!.speaker !== turn.speaker && sorted[i]!.end > turn.start) return true;
    }
    for (let i = index + 1; i < sorted.length && sorted[i]!.start < turn.end; i++) {
      if (sorted[i]!.speaker !== turn.speaker) return true;
    }
    return false;
  };

  const windows: Window[] = [];
  for (const speaker of main) {
    const solo: Window[] = [];
    sorted.forEach((turn, index) => {
      if (turn.speaker !== speaker || turn.end - turn.start < MIN_TURN_SECONDS || overlapsOther(index)) return;
      const length = Math.min(MAX_WINDOW_SECONDS, turn.end - turn.start);
      const middle = (turn.start + turn.end) / 2;
      solo.push({ start: middle - length / 2, end: middle + length / 2 });
    });
    const available = solo.reduce((sum, window) => sum + window.end - window.start, 0);
    windows.push(...evenly(solo, Math.ceil(solo.length * Math.min(1, budget / available))));
  }

  const pauses: Window[] = [];
  let busyUntil = 0;
  for (const turn of sorted) {
    if (turn.start - busyUntil >= MIN_SILENCE_SECONDS) {
      const length = Math.min(SILENCE_WINDOW_SECONDS, turn.start - busyUntil - 0.4);
      const middle = (busyUntil + turn.start) / 2;
      pauses.push({ start: middle - length / 2, end: middle + length / 2 });
    }
    busyUntil = Math.max(busyUntil, turn.end);
  }
  windows.push(...evenly(pauses, SILENCE_WINDOWS));
  return windows.toSorted((a, b) => a.start - b.start);
}

/** What `streamerByMouth` measured; exposed so a run can report how clear the call was. */
export interface MouthVerdict {
  /**
   * The voices that coincide with mouth movement, strongest first; empty when the signal is not clear enough.
   * More than one is normal: the diarizer often splits one person into several voices.
   */
  streamers: number[];
  /**
   * Voices with enough frames to be judged at all, whether or not the mouth moved for them. A voice that is
   * judged and not a streamer is one whose speech coincided with a still mouth.
   */
  judged: number[];
  /** Mean activity while each speaker talks alone. */
  talking: Record<number, number>;
  /** Frames behind each mean. */
  frames: Record<number, number>;
  /** Mean activity while nobody talks, or null without enough such frames. */
  quiet: number | null;
}

/** A mean needs this many frames (2 s at 10 fps) before it counts. */
const MIN_FRAMES = 20;
/** A voice counts as the face's when its mean activity beats the baseline by this factor. */
const MIN_LIFT = 1.25;
/** Activity below this (grey levels) is video noise, whatever the ratio says. */
const MIN_ACTIVITY = 0.15;

/**
 * Which voices the face moves its mouth for. The baseline is the activity while nobody talks; without enough
 * quiet frames it is the calmest judged voice, which needs at least two voices to mean anything.
 */
export function streamerByMouth(samples: MouthSample[], turns: Turn[]): MouthVerdict {
  const sums = new Map<number, { sum: number; frames: number }>();
  const quiet = { sum: 0, frames: 0 };
  for (const sample of samples) {
    const speaking = new Set<number>();
    for (const turn of turns) if (turn.start <= sample.time && sample.time < turn.end) speaking.add(turn.speaker);
    // Overlapping voices say nothing about which of them the mouth follows.
    if (speaking.size > 1) continue;
    const [speaker] = speaking;
    const bucket = speaker === undefined ? quiet : (sums.get(speaker) ?? { sum: 0, frames: 0 });
    bucket.sum += sample.activity;
    bucket.frames++;
    if (speaker !== undefined) sums.set(speaker, bucket);
  }
  const talking: Record<number, number> = {};
  const frames: Record<number, number> = {};
  for (const [speaker, { sum, frames: count }] of sums) {
    talking[speaker] = sum / count;
    frames[speaker] = count;
  }
  const quietMean = quiet.frames >= MIN_FRAMES ? quiet.sum / quiet.frames : null;
  const judged = Object.keys(talking)
    .map(Number)
    .filter((speaker) => frames[speaker]! >= MIN_FRAMES)
    .toSorted((a, b) => talking[b]! - talking[a]!);
  const none: MouthVerdict = { streamers: [], judged: [], talking, frames, quiet: quietMean };
  if (quietMean === null && judged.length < 2) return none;
  const baseline = quietMean ?? talking[judged.at(-1)!]!;
  const streamers = judged.filter((speaker) => talking[speaker]! >= Math.max(MIN_ACTIVITY, baseline * MIN_LIFT));
  return { ...none, streamers, judged };
}
