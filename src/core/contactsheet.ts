/**
 * Contact sheets of a rendered clip for the review critics (Advanced mode): a few JPEG grids of frames at even
 * output times, plus single frames at chosen times (QA faults). A grid cannot show motion or a one-frame defect;
 * that limit is stated in review.ts.
 */
import { join } from "node:path";

import { BIN } from "./config";
import { run } from "./exec";
import { grabJpeg } from "./frames";
import { probeMedia } from "./fx";

export interface ContactSheetOptions {
  /** Directory the JPEGs are written to; must exist. */
  outDir: string;
  /** Grid size; default 3 columns by 4 rows. */
  columns?: number;
  rows?: number;
  /** Width of one tile in px; the height follows the aspect (a 9:16 short gives tall tiles). Default 270. */
  tileWidth?: number;
  /** Frames sampled over the whole clip, at most; default about one per 2 s, between 6 and 36. */
  frames?: number;
  /** Output times that also get a frame of their own (QA faults); at most `MAX_FAULT_FRAMES`, nearest first. */
  faultTimes?: number[];
}

export interface ContactSheet {
  path: string;
  columns: number;
  rows: number;
  /** Output second of each tile, left to right, top to bottom. A last sheet may have fewer than the grid holds. */
  times: number[];
}

export interface ContactSheets {
  duration: number;
  sheets: ContactSheet[];
  /** One frame per requested time, earliest first (times within 0.2 s share a frame). */
  faultFrames: { path: string; time: number }[];
}

export const MAX_FAULT_FRAMES = 6;
/** Width of a single fault frame in px. */
const FAULT_FRAME_WIDTH = 540;
const SECONDS_PER_FRAME = 2;
const MIN_FRAMES = 6;
const MAX_FRAMES = 36;
/** Fault times closer than this share one frame. */
const MERGE_WITHIN = 0.2;

/** How many frames to sample for a clip of `duration` seconds. */
export function frameCount(duration: number, max = MAX_FRAMES): number {
  return Math.min(max, Math.max(MIN_FRAMES, Math.round(duration / SECONDS_PER_FRAME)));
}

/**
 * Output times of the sampled frames: `count` midpoints of equal slices, so the first and last frame are not the
 * black or fade-in edges of the file.
 */
export function sampleTimes(duration: number, count: number): number[] {
  const step = duration / count;
  return Array.from({ length: count }, (_, i) => (i + 0.5) * step);
}

/** Fault times clamped into the clip, sorted, near duplicates merged, capped at MAX_FAULT_FRAMES. */
function faultTimes(times: number[], duration: number): number[] {
  const kept: number[] = [];
  for (const time of times.toSorted((a, b) => a - b)) {
    const clamped = Math.min(Math.max(time, 0), Math.max(0, duration - 0.05));
    if (kept.length && clamped - kept.at(-1)! < MERGE_WITHIN) continue;
    kept.push(clamped);
  }
  return kept.slice(0, MAX_FAULT_FRAMES);
}

async function makeSheet(
  videoPath: string,
  times: number[],
  step: number,
  index: number,
  opts: Required<Pick<ContactSheetOptions, "outDir" | "columns" | "rows" | "tileWidth">>,
  signal?: AbortSignal,
): Promise<ContactSheet> {
  const path = join(opts.outDir, `sheet-${index + 1}.jpg`);
  // Seek to the first tile, then take one frame per `step` seconds. `tile` waits for the grid to fill, or for the
  // end of the stream when the last sheet is short, and writes one picture.
  const filter = [
    `fps=1/${step.toFixed(6)}`,
    `scale=${opts.tileWidth}:-2`,
    `tile=${opts.columns}x${opts.rows}:padding=2:color=black`,
  ].join(",");
  await run(
    BIN.ffmpeg,
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-ss",
      times[0]!.toFixed(3),
      "-i",
      videoPath,
      "-an",
      "-vf",
      filter,
      "-frames:v",
      "1",
      "-q:v",
      "4",
      path,
    ],
    { signal },
  );
  return { path, columns: opts.columns, rows: opts.rows, times };
}

/** Writes the contact sheets and fault frames of `videoPath` into `opts.outDir`. */
export async function makeContactSheets(
  videoPath: string,
  opts: ContactSheetOptions,
  signal?: AbortSignal,
): Promise<ContactSheets> {
  const columns = opts.columns ?? 3;
  const rows = opts.rows ?? 4;
  const tileWidth = opts.tileWidth ?? 270;
  const { duration } = await probeMedia(videoPath);
  const perSheet = columns * rows;
  const count = opts.frames ?? frameCount(duration);
  const step = duration / count;
  const times = sampleTimes(duration, count);

  const sheets: ContactSheet[] = [];
  for (let first = 0; first < times.length; first += perSheet) {
    signal?.throwIfAborted();
    sheets.push(
      await makeSheet(
        videoPath,
        times.slice(first, first + perSheet),
        step,
        sheets.length,
        { outDir: opts.outDir, columns, rows, tileWidth },
        signal,
      ),
    );
  }

  const faultFrames: ContactSheets["faultFrames"] = [];
  for (const time of faultTimes(opts.faultTimes ?? [], duration)) {
    signal?.throwIfAborted();
    const path = join(opts.outDir, `fault-${faultFrames.length + 1}.jpg`);
    await Bun.write(path, await grabJpeg(videoPath, time, FAULT_FRAME_WIDTH));
    faultFrames.push({ path, time });
  }
  return { duration, sheets, faultFrames };
}
