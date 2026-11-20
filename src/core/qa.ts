/**
 * Quality checks of a rendered short (Advanced mode, "quality checks" feature). Everything is measured on the
 * finished mp4 with ffmpeg and reported as faults; nothing is fixed or re-rendered.
 *
 * `measureQa` takes plain inputs (file, ranges in output time, target) so tests can feed it synthetic clips;
 * `qaClip` builds those inputs from a clip, its timeline and the transcript.
 */
import type { ClipQa, ClipSettings, ClipTimeline, QaCheck, Word } from "../shared/types";
import { BIN } from "./config";
import { run } from "./exec";
import { probeMedia, requireLibraryFile, teaserRange } from "./fx";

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

// ---------------------------------------------------------------------------------------------
// Time mapping: source time -> output time
// ---------------------------------------------------------------------------------------------

/**
 * How the output file is put together (see assembleBookends in fx.ts): intro, teaser, clip, outro, back to back.
 * The teaser is a copy of a range of the clip, so a source moment inside it plays twice.
 */
export interface OutputLayout {
  /** Seconds of intro video; 0 = none. */
  intro: number;
  /** Teaser as a range of the clip, seconds from the clip start; null = none. */
  teaser: { start: number; length: number } | null;
  /** Seconds of the clip pass. */
  main: number;
  /** Seconds of outro video; 0 = none. */
  outro: number;
}

/**
 * Where a source-time range sits in the output file: once in the clip segment, and once more in the teaser
 * segment when it overlaps the teaser. Ranges are clipped to the clip; ranges outside it map to nothing.
 */
export function toOutput(layout: OutputLayout, clipStart: number, range: TimeRange): TimeRange[] {
  const a = Math.max(0, range.start - clipStart);
  const b = Math.min(layout.main, range.end - clipStart);
  if (b - a <= 1e-3) return [];
  const { intro, teaser } = layout;
  const mainOffset = intro + (teaser?.length ?? 0);
  const mapped = [{ start: mainOffset + a, end: mainOffset + b }];
  if (teaser) {
    const from = Math.max(a, teaser.start);
    const to = Math.min(b, teaser.start + teaser.length);
    if (to - from > 1e-3) mapped.unshift({ start: intro + from - teaser.start, end: intro + to - teaser.start });
  }
  return mapped;
}

const overlaps = (a: TimeRange, b: TimeRange) => a.start < b.end && b.start < a.end;
const within = (t: number, ranges: TimeRange[]) => ranges.some((range) => t >= range.start && t <= range.end);
const pad = (range: TimeRange, by: number): TimeRange => ({ start: range.start - by, end: range.end + by });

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
export function findFlashes(frames: { time: number; diff: number }[]): number[] {
  const times: number[] = [];
  for (let i = 1; i + 2 < frames.length; i++) {
    const a = frames[i]!.diff;
    const b = frames[i + 1]!.diff;
    if (a < FLASH_MIN_DIFF || b < a * FLASH_PAIR_RATIO) continue;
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
  signal?: AbortSignal,
): Promise<Fault[]> {
  const frames = await printMetadata(
    path,
    "video",
    `scale=${ANALYSIS_WIDTH}:-2:flags=area,scdet,blackdetect=d=${BLACK_MIN_SECONDS},` +
      `freezedetect=n=${FREEZE_NOISE}:d=${FREEZE_MIN_SECONDS},metadata=mode=print:file=-`,
    signal,
  );
  const faults: Fault[] = [];

  const blacks = runsOf(frames, "lavfi.black_start", "lavfi.black_end").filter(
    (black) => !bookends.some((b) => overlaps(black, b)),
  );
  const unintended = (t: number) => !within(t, intended) && !within(t, bookends);
  for (const black of blacks) {
    if (!unintended(black.start)) continue;
    faults.push({
      check: "black",
      time: black.start,
      detail: `black picture for ${seconds(black.end - black.start)} at ${seconds(black.start)}`,
    });
  }

  const diffs = frames
    .filter((frame) => frame.values.has("lavfi.scd.mafd"))
    .map((frame) => ({ time: frame.time, diff: frame.values.get("lavfi.scd.mafd")! }));
  for (const time of findFlashes(diffs)) {
    // A one-frame black insert is both a flash and a black run: report it once, as black.
    if (
      !unintended(time) ||
      blacks.some((black) => time >= black.start - SAME_EVENT && time <= black.end + SAME_EVENT)
    ) {
      continue;
    }
    faults.push({ check: "flash", time, detail: `one-frame flash at ${seconds(time)}` });
  }

  for (const freeze of runsOf(frames, "lavfi.freezedetect.freeze_start", "lavfi.freezedetect.freeze_end")) {
    if (bookends.some((b) => overlaps(freeze, b))) continue;
    faults.push({
      check: "frozen",
      time: freeze.start,
      detail: `picture frozen for ${seconds(freeze.end - freeze.start)} at ${seconds(freeze.start)}`,
    });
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
export function soundOverVoiceFaults(samples: Momentary[], speech: TimeRange[], effects: TimeRange[]): Fault[] {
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
    if (loudest - speechLevel <= SOUND_OVER_VOICE_LU) continue;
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

async function soundFaults(
  path: string,
  speech: TimeRange[],
  effects: TimeRange[],
  target: number,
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

  if (loudness === null) {
    faults.push({ check: "loudness", time: null, detail: "the audio is silent" });
    return { faults, loudness, truePeak };
  }
  if (Math.abs(loudness - target) > LOUDNESS_TOLERANCE) {
    faults.push({
      check: "loudness",
      time: null,
      detail: `integrated loudness ${loudness.toFixed(1)} LUFS, target ${target} LUFS (±${LOUDNESS_TOLERANCE} LU)`,
    });
  }
  if (truePeak !== null && truePeak > TRUE_PEAK_LIMIT) {
    faults.push({
      check: "truePeak",
      time: null,
      detail: `true peak ${truePeak.toFixed(1)} dBTP, above ${TRUE_PEAK_LIMIT} dBTP`,
    });
  }

  const samples: Momentary[] = frames
    .filter((frame) => frame.values.has("lavfi.r128.M"))
    .map((frame) => ({
      // The frame starts at its pts; the window ends with the frame.
      center: frame.time + EBUR_FRAME - MOMENTARY_WINDOW / 2,
      level: frame.values.get("lavfi.r128.M")!,
    }));
  faults.push(...soundOverVoiceFaults(samples, speech, effects));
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

const FAULT_ORDER: QaCheck[] = ["flash", "black", "frozen", "loudness", "truePeak", "soundOverVoice"];

/** Measures a rendered file. A file without an audio track skips the sound checks. */
export async function measureQa(input: QaMeasureInput, signal?: AbortSignal): Promise<QaMeasurement> {
  const [{ hasAudio }, picture] = await Promise.all([
    probeMedia(input.path),
    pictureFaults(input.path, input.bookends, input.intended, signal),
  ]);
  const sound = hasAudio
    ? await soundFaults(input.path, input.speech, input.effects, input.target, signal)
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
  clip: { start: number; end: number; timeline: ClipTimeline; settings: Pick<ClipSettings, "intro" | "outro"> };
  /** Words of the whole transcript (source time). */
  words: Word[];
  libraryDir: string;
  target: number;
  /** ClipRender.renderedAt of the file. */
  renderedAt: string;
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
  const layout: OutputLayout = {
    intro: introLength,
    teaser: teaserRange(clip.timeline, clip),
    main: clip.end - clip.start,
    outro: outroLength,
  };
  const total = layout.intro + (layout.teaser?.length ?? 0) + layout.main + layout.outro;
  const mapped = (ranges: TimeRange[]) => ranges.flatMap((range) => toOutput(layout, clip.start, range));

  const bookends: TimeRange[] = [];
  if (layout.intro > 0) bookends.push({ start: 0, end: layout.intro });
  if (layout.outro > 0) bookends.push({ start: total - layout.outro, end: total });
  const joins = [layout.intro, layout.intro + (layout.teaser?.length ?? 0), total - layout.outro].filter(
    (t) => t > 0 && t < total,
  );
  const items = clip.timeline.items;
  const intended = [
    ...joins.map((t) => ({ start: t - JOIN_PAD, end: t + JOIN_PAD })),
    ...mapped(items.filter((item) => item.kind === "flash" || item.kind === "look")).map((range) =>
      pad(range, INTENDED_PAD),
    ),
  ];
  const effects = mapped(items.filter((item) => item.kind === "sound" || item.kind === "voice"));

  const measured = await measureQa(
    {
      path: input.path,
      bookends,
      intended,
      speech: mapped(speechRanges(input.words, clip)),
      effects,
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
