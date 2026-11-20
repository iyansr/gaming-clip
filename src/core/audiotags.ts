/**
 * Non-speech sounds of a recording (laughter, screaming, applause, ...) as `Transcript.audioEvents`. Two sources:
 * ElevenLabs rows of type `audio_event`, and the annotations whisper itself writes (`*Sigh*`, `[laughs]`, `(gasp)`).
 */
import type { Segment, Transcript } from "../shared/types";

export interface AudioEvent {
  start: number;
  end: number;
  label: string;
}

/** Variants of one sound, as vendors and whisper spell them (English and Indonesian), mapped to one label. */
const CANONICAL: [RegExp, string][] = [
  [
    /^(?:laugh(?:s|ed|ing|ter)?|chuckl(?:e|es|ed|ing)|giggl(?:e|es|ed|ing)|cackl(?:e|es|ed|ing)|tertawa|ketawa|tawa)$/,
    "laughter",
  ],
  [/^(?:scream(?:s|ed|ing)?|shriek(?:s|ed|ing)?)$/, "screaming"],
  [/^(?:gasp(?:s|ed|ing)?)$/, "gasp"],
  [/^(?:cheer(?:s|ed|ing)?)$/, "cheering"],
  [/^(?:applause|applauding|clap(?:s|ping)?|clapping)$/, "applause"],
  [/^(?:sigh(?:s|ed|ing)?)$/, "sigh"],
  [/^(?:groan(?:s|ed|ing)?)$/, "groan"],
  [/^(?:cry|cries|crying|sob(?:s|bing)?)$/, "crying"],
];

/** Annotation forms whisper writes: `[X]`, `(X)`, `*X*`. */
const ONE_ANNOTATION = /^(?:\[([^\]]*)\]|\(([^)]*)\)|\*([^*]*)\*)$/;
const ANY_ANNOTATION = /\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g;
const ONLY_ANNOTATIONS = /^(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*)(?:\s+(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*))*$/;

/** Whisper repeats one annotation in a loop when its decoder derails; this many in a row is never a real sound. */
const MAX_REAL_REPEATS = 2;
/** whisper's annotation segments span its decode window; a reaction longer than this is a hallucinated span. */
const MAX_WHISPER_EVENT_SECONDS = 8;
/** Same-label annotations closer than this are one sound. */
const MERGE_GAP_SECONDS = 1;
const MIN_EVENT_SECONDS = 0.05;

/** `"(Laughs)"` -> `"laughter"`, `"(footsteps)"` -> `"footsteps"`: brackets stripped, lowercase, known variants unified. */
export function normalizeAudioLabel(raw: string): string {
  let text = raw.trim();
  const match = ONE_ANNOTATION.exec(text);
  if (match) text = match[1] ?? match[2] ?? match[3] ?? "";
  text = text.trim().toLowerCase().replace(/\s+/g, " ");
  for (const [pattern, label] of CANONICAL) if (pattern.test(text)) return label;
  return text;
}

/** Orders events, drops empty labels and unusable times, and clamps spans into [0, duration]. */
export function cleanAudioEvents(events: AudioEvent[], duration: number): AudioEvent[] {
  return events
    .filter((event) => event.label.length > 0 && Number.isFinite(event.start) && Number.isFinite(event.end))
    .map((event) => {
      const start = Math.min(Math.max(event.start, 0), Math.max(0, duration - MIN_EVENT_SECONDS));
      const end = Math.min(Math.max(event.end, start + MIN_EVENT_SECONDS), Math.max(duration, MIN_EVENT_SECONDS));
      return { start, end, label: event.label };
    })
    .toSorted((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Reaction sounds whisper wrote into its transcript: whole-segment annotations (segments without words) and
 * single annotation words inside a sentence. Anything that is not a known reaction (`*music*`, `*Pengalaman*`, a
 * misheard word between asterisks) is ignored, and so is a run of more than 2 equal annotations in a row: whisper
 * does that, with 1 s segments, when its decoder derails. The transcript itself is not changed.
 */
export function audioEventsFromSegments(segments: Segment[]): AudioEvent[] {
  const found: AudioEvent[] = [];
  for (const segment of segments) {
    if (segment.words.length === 0) {
      const text = segment.text.trim();
      if (!ONLY_ANNOTATIONS.test(text)) continue;
      for (const annotation of text.match(ANY_ANNOTATION) ?? []) {
        found.push({
          start: segment.start,
          end: segment.end,
          label: normalizeAudioLabel(annotation),
        });
      }
      continue;
    }
    for (const word of segment.words) {
      if (ONE_ANNOTATION.test(word.text)) {
        found.push({
          start: word.start,
          end: word.end,
          label: normalizeAudioLabel(word.text),
        });
      }
    }
  }
  const reactions = new Set(CANONICAL.map(([, label]) => label));
  const sorted = found.filter((event) => reactions.has(event.label)).toSorted((a, b) => a.start - b.start);

  const runs: { start: number; end: number; label: string; count: number }[] = [];
  for (const event of sorted) {
    const last = runs.findLast((run) => run.label === event.label);
    if (last && event.start - last.end <= MERGE_GAP_SECONDS) {
      last.end = Math.max(last.end, event.end);
      last.count++;
    } else {
      runs.push({ ...event, count: 1 });
    }
  }
  return runs
    .filter((run) => run.count <= MAX_REAL_REPEATS && run.end - run.start <= MAX_WHISPER_EVENT_SECONDS)
    .map(({ start, end, label }) => ({ start, end, label }));
}

/**
 * The audio events of a transcript: those a hosted transcript carries, else the reaction sounds whisper
 * annotated. Callers gate on `advancedOn("events", force)`; this does not.
 */
export function audioEventsOf(transcript: Transcript): AudioEvent[] {
  return transcript.audioEvents ?? audioEventsFromSegments(transcript.segments);
}
