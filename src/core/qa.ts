/**
 * Quality checks of a rendered short (Advanced mode, "quality checks" feature). Everything is measured on the
 * finished mp4 with ffmpeg and reported as faults; nothing is fixed or re-rendered.
 *
 * `measureQa` takes plain inputs (file, ranges in output time, target) so tests can feed it synthetic clips;
 * `qaClip` builds those inputs from a clip, its timeline and the transcript.
 */
import { buildCues } from "../shared/captions";
import { buildMainTimeMap, buildTimeMap, hasRetiming, mapWords, type TimeMap } from "../shared/timemap";
import type { ClipQa, ClipSettings, ClipTimeline, QaCheck, Word } from "../shared/types";
import { BIN } from "./config";
import { run } from "./exec";
import { probeMedia, requireLibraryFile } from "./fx";
import { qaRules } from "./rules";

export interface TimeRange {
  start: number;
  end: number;
}

type Fault = ClipQa["faults"][number];

// ---------------------------------------------------------------------------------------------
// Thresholds. Picture values are on scdet's 0..100 scale (mean absolute difference between two frames,
// in percent of the full range) of a 108 px wide copy of the frame.
// ---------------------------------------------------------------------------------------------

/** Width of the frame the picture checks look at; they only need big changes, so small is fast and noise-free. */
const ANALYSIS_WIDTH = 108;
/**
 * A one-frame flash makes the difference to the previous frame jump at frame i (the flash arrives) and again at
 * frame i + 1 (the picture comes back), while frames i - 1 and i + 2 are calm. A hard cut jumps once only. Measured:
 * a black frame in testsrc2 gives about 40 at both frames and about 1 around them.
 */
const FLASH_MIN_DIFF = 15;
/** The second jump of a flash is at least this share of the first one ... */
const FLASH_PAIR_RATIO = 0.6;
/** ... and the frames next to the pair are at most this share of it. */
const FLASH_CALM_RATIO = 0.25;
/** blackdetect: shortest black run reported; one frame at 30 fps is 0.033 s. */
const BLACK_MIN_SECONDS = 0.03;
/** freezedetect: noise tolerance (fraction of the range) and shortest freeze reported. */
const FREEZE_NOISE = 0.001;
const FREEZE_MIN_SECONDS = 0.2;
/** Integrated loudness may be this many LU away from the target (either way). */
const LOUDNESS_TOLERANCE = 2;
/** True peak above this is reported, dBTP (the EBU R128 / streaming-platform ceiling). */
const TRUE_PEAK_LIMIT = -1;
/** A sound or voice effect over speech may be at most this many LU louder (momentary) than the speech alone. */
const SOUND_OVER_VOICE_LU = 6;
/** Momentary loudness below this is the gate's "nothing here" value, not a level. */
const SILENCE_LUFS = -70;
/** ebur128 momentary window and the frame it reports in. */
const MOMENTARY_WINDOW = 0.4;
const EBUR_FRAME = 0.1;
/** Speech reference needs at least this many momentary samples (0.1 s each). */
const MIN_SPEECH_SAMPLES = 5;
/** A fault this close to an intended event or a join of the segments is the event, not a fault. */
const INTENDED_PAD = 0.1;
const JOIN_PAD = 0.15;
/** Words closer than this belong to one stretch of speech. */
const SPEECH_GAP = 0.4;
/** A flash fault this close to a black run is the same event. */
const SAME_EVENT = 0.1;
/** A caption cue may start this many seconds away from speech energy (caption-sync check). */
const CAPTION_ONSET_TOLERANCE = 0.25;

const overlaps = (a: TimeRange, b: TimeRange) => a.start < b.end && b.start < a.end;
const within = (t: number, ranges: TimeRange[]) => ranges.some((range) => t >= range.start && t <= range.end);
const pad = (range: TimeRange, by: number): TimeRange => ({ start: range.start - by, end: range.end + by });

/** Effective thresholds for one measurement: the rules override when set, the constant otherwise. */
interface QaValues {
  flashMinDiff: number;
  flashPairRatio: number;
  blackMinSeconds: number;
  freezeMinSeconds: number;
  loudnessTolerance: number;
  truePeakLimit: number;
  soundOverVoiceLu: number;
  captionOnsetTolerance: number;
}

interface QaOptions {
  disabled: string[];
  values: QaValues;
}

// ---------------------------------------------------------------------------------------------
// ffmpeg metadata
// ---------------------------------------------------------------------------------------------

interface MetaFrame {
  time: number;
  values: Map<string, number>;
}

/** Parses `metadata=mode=print` output: a `frame:N pts:P pts_time:T` line, then `key=value` lines. */
function parseMetadata(text: string): MetaFrame[] {
  const frames: MetaFrame[] = [];
  let current: MetaFrame | null = null;
  for (const line of text.split("\n")) {
    const header = /^frame:\d+\s+pts:-?\d+\s+pts_time:(-?[\d.]+)/.exec(line);
    if (header) {
      current = { time: Number(header[1]), values: new Map() };
      frames.push(current);
      continue;
    }
    const eq = line.indexOf("=");
    if (!current || eq === -1) continue;
    const value = Number(line.slice(eq + 1));
    if (Number.isFinite(value)) current.values.set(line.slice(0, eq), value);
  }
  return frames;
}

/** Runs ffmpeg with the metadata of `filter` printed on stdout; the decoded stream goes nowhere. */
async function printMetadata(
  path: string,
  stream: "video" | "audio",
  filter: string,
  signal?: AbortSignal,
): Promise<MetaFrame[]> {
  const args = ["-hide_banner", "-nostats", "-loglevel", "error", "-i", path];
  args.push(stream === "video" ? "-an" : "-vn", stream === "video" ? "-vf" : "-af", filter, "-f", "null", "-");
  const { stdout } = await run(BIN.ffmpeg, args, { signal });
  return parseMetadata(stdout);
}

// ---------------------------------------------------------------------------------------------
// Picture
// ---------------------------------------------------------------------------------------------

/** Start times of one-frame flashes: the picture jumps away for exactly one frame and comes back. */
export function findFlashes(
  frames: { time: number; diff: number }[],
  limits: { minDiff?: number; pairRatio?: number } = {},
): number[] {
  const minDiff = limits.minDiff ?? FLASH_MIN_DIFF;
  const pairRatio = limits.pairRatio ?? FLASH_PAIR_RATIO;
  const times: number[] = [];
  for (let i = 1; i + 2 < frames.length; i++) {
    const a = frames[i]!.diff;
    const b = frames[i + 1]!.diff;
    if (a < minDiff || b < a * pairRatio) continue;
    const calm = Math.min(a, b) * FLASH_CALM_RATIO;
    if (frames[i - 1]!.diff > calm || frames[i + 2]!.diff > calm) continue;
    times.push(frames[i]!.time);
    i++;
  }
  return times;
}

/** Ranges from `<prefix>_start` / `<prefix>_end` metadata; a run still open at the end of the file ends there. */
function runsOf(frames: MetaFrame[], startKey: string, endKey: string): TimeRange[] {
  const runs: TimeRange[] = [];
  let open: number | null = null;
  for (const frame of frames) {
    const start = frame.values.get(startKey);
    if (start !== undefined) open = start;
    const end = frame.values.get(endKey);
    if (end !== undefined && open !== null) {
      runs.push({ start: open, end });
      open = null;
    }
  }
  if (open !== null) {
    const last = frames[frames.length - 1];
    if (last && last.time > open) runs.push({ start: open, end: last.time });
  }
  return runs;
}

const seconds = (n: number) => `${n.toFixed(2)} s`;

async function pictureFaults(
  path: string,
  bookends: TimeRange[],
  intended: TimeRange[],
  options: QaOptions,
  signal?: AbortSignal,
): Promise<Fault[]> {
  const flash = !options.disabled.includes("flash");
  const black = !options.disabled.includes("black");
  const frozen = !options.disabled.includes("frozen");
  if (!flash && !black && !frozen) return [];

  const filters = [`scale=${ANALYSIS_WIDTH}:-2:flags=area`];
  if (flash) filters.push("scdet");
  if (black) filters.push(`blackdetect=d=${options.values.blackMinSeconds}`);
  if (frozen) filters.push(`freezedetect=n=${FREEZE_NOISE}:d=${options.values.freezeMinSeconds}`);
  filters.push("metadata=mode=print:file=-");
  const frames = await printMetadata(path, "video", filters.join(","), signal);
  const faults: Fault[] = [];

  const blacks = black
    ? runsOf(frames, "lavfi.black_start", "lavfi.black_end").filter(
        (blackRun) => !bookends.some((b) => overlaps(blackRun, b)),
      )
    : [];
  const unintended = (t: number) => !within(t, intended) && !within(t, bookends);
  for (const blackRun of blacks) {
    if (!unintended(blackRun.start)) continue;
    faults.push({
      check: "black",
      time: blackRun.start,
      detail: `black picture for ${seconds(blackRun.end - blackRun.start)} at ${seconds(blackRun.start)}`,
    });
  }

  if (flash) {
    const diffs = frames
      .filter((frame) => frame.values.has("lavfi.scd.mafd"))
      .map((frame) => ({ time: frame.time, diff: frame.values.get("lavfi.scd.mafd")! }));
    const limits = { minDiff: options.values.flashMinDiff, pairRatio: options.values.flashPairRatio };
    for (const time of findFlashes(diffs, limits)) {
      // A one-frame black insert is both a flash and a black run: report it once, as black.
      if (
        !unintended(time) ||
        blacks.some((blackRun) => time >= blackRun.start - SAME_EVENT && time <= blackRun.end + SAME_EVENT)
      ) {
        continue;
      }
      faults.push({ check: "flash", time, detail: `one-frame flash at ${seconds(time)}` });
    }
  }

  if (frozen) {
    for (const freeze of runsOf(frames, "lavfi.freezedetect.freeze_start", "lavfi.freezedetect.freeze_end")) {
      if (bookends.some((b) => overlaps(freeze, b))) continue;
      faults.push({
        check: "frozen",
        time: freeze.start,
        detail: `picture frozen for ${seconds(freeze.end - freeze.start)} at ${seconds(freeze.start)}`,
      });
    }
  }
  return faults;
}

// ---------------------------------------------------------------------------------------------
// Sound
// ---------------------------------------------------------------------------------------------

interface Momentary {
  /** Middle of the 0.4 s window the level was measured over, seconds. */
  center: number;
  /** LUFS */
  level: number;
}

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/**
 * Sounds and voice effects that play over speech louder than the speech itself. The reference is the median
 * momentary loudness of speech that has no effect on it; an effect fails when its loudest momentary level over
 * the speech it covers is more than SOUND_OVER_VOICE_LU above that. Without enough plain speech there is no
 * reference and nothing is reported.
 */
export function soundOverVoiceFaults(
  samples: Momentary[],
  speech: TimeRange[],
  effects: TimeRange[],
  limit = SOUND_OVER_VOICE_LU,
): Fault[] {
  const half = MOMENTARY_WINDOW / 2;
  const touched = effects.map((range) => pad(range, half));
  const reference = samples
    .filter(
      (s) =>
        s.level > SILENCE_LUFS &&
        speech.some((r) => s.center - half >= r.start && s.center + half <= r.end) &&
        !touched.some((r) => s.center >= r.start && s.center <= r.end),
    )
    .map((s) => s.level);
  if (reference.length < MIN_SPEECH_SAMPLES) return [];
  const speechLevel = median(reference);

  const faults: Fault[] = [];
  for (const effect of effects) {
    // Only the part of the effect that speech covers counts.
    const covered = speech
      .filter((r) => overlaps(r, effect))
      .map((r) => ({ start: Math.max(r.start, effect.start), end: Math.min(r.end, effect.end) }))
      .filter((r) => r.end - r.start >= 0.3);
    const levels = samples
      .filter((s) => s.level > SILENCE_LUFS && covered.some((r) => s.center >= r.start && s.center <= r.end))
      .map((s) => s.level);
    if (levels.length === 0) continue;
    const loudest = Math.max(...levels);
    if (loudest - speechLevel <= limit) continue;
    faults.push({
      check: "soundOverVoice",
      time: effect.start,
      detail:
        `sound at ${seconds(effect.start)} is ${(loudest - speechLevel).toFixed(1)} LU louder than the speech ` +
        `(${loudest.toFixed(1)} vs ${speechLevel.toFixed(1)} LUFS)`,
    });
  }
  return faults;
}

/**
 * Caption cues must land on audible speech: a cue whose start has no momentary loudness above the silence gate
 * within CAPTION_ONSET_TOLERANCE seconds is late or early. Captions are checked off by default (rules).
 */
export function captionSyncFaults(
  samples: Momentary[],
  starts: number[],
  tolerance = CAPTION_ONSET_TOLERANCE,
): Fault[] {
  const faults: Fault[] = [];
  for (const start of starts) {
    const audible = samples.some(
      (sample) => sample.level > SILENCE_LUFS && Math.abs(sample.center - start) <= tolerance,
    );
    if (audible) continue;
    faults.push({
      check: "captionSync",
      time: start,
      detail: `caption at ${seconds(start)} starts without speech energy`,
    });
  }
  return faults;
}

interface SoundOptions extends QaOptions {
  captionStarts: number[];
}

async function soundFaults(
  path: string,
  speech: TimeRange[],
  effects: TimeRange[],
  target: number,
  options: SoundOptions,
  signal?: AbortSignal,
): Promise<{ faults: Fault[]; loudness: number | null; truePeak: number | null }> {
  const frames = await printMetadata(
    path,
    "audio",
    "ebur128=peak=true:metadata=1:framelog=quiet,ametadata=mode=print:file=-",
    signal,
  );
  const faults: Fault[] = [];
  const integrated = frames.at(-1)?.values.get("lavfi.r128.I");
  const peak = Math.max(0, ...frames.map((frame) => frame.values.get("lavfi.r128.true_peak") ?? 0));
  const loudness = integrated !== undefined && integrated > SILENCE_LUFS ? integrated : null;
  const truePeak = peak > 0 ? 20 * Math.log10(peak) : null;

  const loudnessOn = !options.disabled.includes("loudness");
  if (loudnessOn) {
    if (loudness === null) {
      faults.push({ check: "loudness", time: null, detail: "the audio is silent" });
    } else if (Math.abs(loudness - target) > options.values.loudnessTolerance) {
      faults.push({
        check: "loudness",
        time: null,
        detail:
          `integrated loudness ${loudness.toFixed(1)} LUFS, target ${target} LUFS ` +
          `(±${options.values.loudnessTolerance} LU)`,
      });
    }
  }
  if (!options.disabled.includes("truePeak") && truePeak !== null && truePeak > options.values.truePeakLimit) {
    faults.push({
      check: "truePeak",
      time: null,
      detail: `true peak ${truePeak.toFixed(1)} dBTP, above ${options.values.truePeakLimit} dBTP`,
    });
  }

  const samples: Momentary[] = frames
    .filter((frame) => frame.values.has("lavfi.r128.M"))
    .map((frame) => ({
      // The frame starts at its pts; the window ends with the frame.
      center: frame.time + EBUR_FRAME - MOMENTARY_WINDOW / 2,
      level: frame.values.get("lavfi.r128.M")!,
    }));
  if (!options.disabled.includes("soundOverVoice")) {
    faults.push(...soundOverVoiceFaults(samples, speech, effects, options.values.soundOverVoiceLu));
  }
  if (!options.disabled.includes("captionSync")) {
    faults.push(...captionSyncFaults(samples, options.captionStarts, options.values.captionOnsetTolerance));
  }
  return { faults, loudness, truePeak };
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

export interface QaMeasureInput {
  /** The rendered file. */
  path: string;
  /** Output-time ranges that are not the clip (intro and outro videos): picture checks skip them. */
  bookends: TimeRange[];
  /** Output-time ranges where a jump in the picture is intended (flash and look items, joins): no flash or black fault. */
  intended: TimeRange[];
  /** Output-time ranges of speech. */
  speech: TimeRange[];
  /** Output-time ranges where a library sound or a voice effect plays. */
  effects: TimeRange[];
  /** Output-time starts of the caption cues (the caption-sync check is off by default). */
  captionStarts?: number[];
  /** Loudness target, LUFS. */
  target: number;
}

export interface QaMeasurement {
  faults: Fault[];
  /** Integrated loudness, LUFS; null for silence or a file without audio. */
  loudness: number | null;
  /** dBTP; null for silence or a file without audio. */
  truePeak: number | null;
}

const FAULT_ORDER: QaCheck[] = ["flash", "black", "frozen", "loudness", "truePeak", "soundOverVoice", "captionSync"];

/** Measures a rendered file. A file without an audio track skips the sound checks. */
export async function measureQa(input: QaMeasureInput, signal?: AbortSignal): Promise<QaMeasurement> {
  const rules = qaRules();
  const options: QaOptions = {
    disabled: rules.disabled,
    values: {
      flashMinDiff: rules.thresholds.FLASH_MIN_DIFF ?? FLASH_MIN_DIFF,
      flashPairRatio: rules.thresholds.FLASH_PAIR_RATIO ?? FLASH_PAIR_RATIO,
      blackMinSeconds: rules.thresholds.BLACK_MIN_SECONDS ?? BLACK_MIN_SECONDS,
      freezeMinSeconds: rules.thresholds.FREEZE_MIN_SECONDS ?? FREEZE_MIN_SECONDS,
      loudnessTolerance: rules.thresholds.LOUDNESS_TOLERANCE ?? LOUDNESS_TOLERANCE,
      truePeakLimit: rules.thresholds.TRUE_PEAK_LIMIT ?? TRUE_PEAK_LIMIT,
      soundOverVoiceLu: rules.thresholds.SOUND_OVER_VOICE_LU ?? SOUND_OVER_VOICE_LU,
      captionOnsetTolerance: rules.thresholds.CAPTION_ONSET_TOLERANCE ?? CAPTION_ONSET_TOLERANCE,
    },
  };
  const [{ hasAudio }, picture] = await Promise.all([
    probeMedia(input.path),
    pictureFaults(input.path, input.bookends, input.intended, options, signal),
  ]);
  const sound = hasAudio
    ? await soundFaults(
        input.path,
        input.speech,
        input.effects,
        input.target,
        { ...options, captionStarts: input.captionStarts ?? [] },
        signal,
      )
    : { faults: [], loudness: null, truePeak: null };
  const faults = [...picture, ...sound.faults].toSorted(
    (a, b) =>
      (a.time ?? Infinity) - (b.time ?? Infinity) || FAULT_ORDER.indexOf(a.check) - FAULT_ORDER.indexOf(b.check),
  );
  return { faults, loudness: sound.loudness, truePeak: sound.truePeak };
}

/** Merges words into stretches of speech, source seconds. */
function speechRanges(words: Word[], clip: TimeRange): TimeRange[] {
  const ranges: TimeRange[] = [];
  for (const word of words.toSorted((a, b) => a.start - b.start)) {
    if (word.end <= clip.start || word.start >= clip.end) continue;
    const last = ranges.at(-1);
    if (last && word.start - last.end < SPEECH_GAP) last.end = Math.max(last.end, word.end);
    else ranges.push({ start: word.start, end: word.end });
  }
  return ranges;
}

export interface QaClipInput {
  /** The rendered file. */
  path: string;
  clip: {
    start: number;
    end: number;
    timeline: ClipTimeline;
    /** Subtitles and their style are optional so callers that do not check captions stay unchanged. */
    settings: Pick<ClipSettings, "intro" | "outro"> & Partial<Pick<ClipSettings, "subtitles" | "captionStyle">>;
  };
  /** Words of the whole transcript (source time). */
  words: Word[];
  libraryDir: string;
  target: number;
  /** ClipRender.renderedAt of the file. */
  renderedAt: string;
}

/** Output starts of the caption cues, mapped the way render.ts burns them (main pass, after intro and teaser). */
function captionStartsOf(clip: QaClipInput["clip"], words: Word[], map: TimeMap): number[] {
  const { subtitles, captionStyle } = clip.settings;
  if (!subtitles || !captionStyle) return [];
  const timed = { start: clip.start, end: clip.end, timeline: clip.timeline };
  const main = buildMainTimeMap(timed);
  const cues = hasRetiming(timed)
    ? buildCues(mapWords(words, main), 0, main.duration, captionStyle)
    : buildCues(words, clip.start, clip.end, captionStyle);
  const starts = new Set<number>();
  for (const cue of cues) {
    const source = main.toSource(cue.start);
    if (source === null) continue;
    // The teaser and the main pass both hold this source moment; the last is the main pass, where cues are burned.
    const output = map.toOutput(source).at(-1);
    if (output !== undefined) starts.add(Math.round(output * 1000) / 1000);
  }
  return [...starts].toSorted((a, b) => a - b);
}

/**
 * Quality checks of a rendered clip. Flash and look items, and the joins between intro, teaser, clip and outro, are
 * intended; intro and outro videos are not judged for picture at all.
 */
export async function qaClip(input: QaClipInput, signal?: AbortSignal): Promise<ClipQa> {
  const { clip } = input;
  const { intro, outro } = clip.settings;
  const introLength = intro
    ? (await probeMedia(await requireLibraryFile(input.libraryDir, intro, "The intro"))).duration
    : 0;
  const outroLength = outro
    ? (await probeMedia(await requireLibraryFile(input.libraryDir, outro, "The outro"))).duration
    : 0;
  const map = buildTimeMap(clip, { introDuration: introLength, outroDuration: outroLength });
  const total = map.duration;
  const mapped = (ranges: TimeRange[]) =>
    ranges.flatMap((range) =>
      map.rangeToOutput(range.start, range.end).map((piece) => ({ start: piece.outStart, end: piece.outEnd })),
    );

  const bookends: TimeRange[] = [];
  if (introLength > 0) bookends.push({ start: 0, end: introLength });
  if (outroLength > 0) bookends.push({ start: total - outroLength, end: total });
  // Joins: where intro, teaser copy and clip meet, the outro starts, and every cut between beats (a speed change
  // inside one take is not a cut).
  const cuts = map.segments.filter((s, i) => i > 0 && Math.abs(map.segments[i - 1]!.srcEnd - s.srcStart) > 1e-3);
  const joins = [introLength, ...cuts.map((s) => s.outStart), total - outroLength]
    .filter((t) => t > 0 && t < total)
    .filter((t, i, all) => all.indexOf(t) === i);
  const items = clip.timeline.items;
  const intended = [
    ...joins.map((t) => ({ start: t - JOIN_PAD, end: t + JOIN_PAD })),
    ...mapped(items.filter((item) => item.kind === "flash" || item.kind === "look")).map((range) =>
      pad(range, INTENDED_PAD),
    ),
  ];
  // Music beds are ducked under the clip audio by construction, so they are not "sound over voice" candidates.
  const effects = mapped(items.filter((item) => item.kind === "sound" || item.kind === "voice"));

  const measured = await measureQa(
    {
      path: input.path,
      bookends,
      intended,
      speech: mapped(speechRanges(input.words, clip)),
      effects,
      captionStarts: captionStartsOf(clip, input.words, map),
      target: input.target,
    },
    signal,
  );
  return {
    passed: measured.faults.length === 0,
    faults: measured.faults,
    loudness: measured.loudness,
    truePeak: measured.truePeak,
    checkedAt: new Date().toISOString(),
    renderedAt: input.renderedAt,
  };
}

/** `ok`, `3 faults` or `-` (never checked), for the clip table. */
export function describeQa(qa: ClipQa | undefined): string {
  if (!qa) return "-";
  return qa.passed ? "ok" : `${qa.faults.length} fault${qa.faults.length === 1 ? "" : "s"}`;
}
