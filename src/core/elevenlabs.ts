/** ElevenLabs speech-to-text (Scribe): one call returns the words with timestamps and who said each. */
import type { Segment, Transcript, Word } from "../shared/types";
import { cleanAudioEvents, normalizeAudioLabel } from "./audiotags";
import type { Turn } from "./mouth";
import { elevenLabsKey } from "./settings";
import { fitToTimeline, NO_SPACE_LANGUAGES, sentenceSegments } from "./transcribe";

/** Current recorded-audio model (checked against the ElevenLabs docs on 2026-11-20); `scribe_v2` is the previous one. */
export const ELEVENLABS_STT_MODEL = "scribe_v3";
const DEFAULT_BASE_URL = "https://api.elevenlabs.io";
/** A 10-hour stream is about 1.1 GB of 16 kHz PCM; uploading and transcribing it takes a while. */
const REQUEST_TIMEOUT_MS = 90 * 60 * 1000;
/** Words of one voice closer together than this are one turn. */
const TURN_GAP_SECONDS = 1;

/** ISO 639-3 codes the API answers with, mapped to the ISO 639-1 codes the rest of the app uses. */
const ISO3_TO_ISO1: Record<string, string> = {
  eng: "en",
  ind: "id",
  msa: "ms",
  zsm: "ms",
  spa: "es",
  por: "pt",
  fra: "fr",
  deu: "de",
  ita: "it",
  nld: "nl",
  pol: "pl",
  rus: "ru",
  ukr: "uk",
  tur: "tr",
  ara: "ar",
  heb: "he",
  hin: "hi",
  ben: "bn",
  tha: "th",
  vie: "vi",
  jpn: "ja",
  kor: "ko",
  zho: "zh",
  cmn: "zh",
  fil: "tl",
  tgl: "tl",
  swe: "sv",
  nor: "no",
  dan: "da",
  fin: "fi",
  ell: "el",
  ces: "cs",
  ron: "ro",
  hun: "hu",
};

/** One row of the API's `words` array. */
interface ApiWord {
  text: string;
  type: "word" | "spacing" | "audio_event";
  start?: number | null;
  end?: number | null;
  speaker_id?: string | null;
}

interface ApiTranscript {
  language_code?: string;
  words?: ApiWord[];
}

function apiBase(): string {
  return (Bun.env.GCLIP_ELEVENLABS_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/** The vendor's own explanation when it gave one (`{detail: {message}}`, `{detail: "..."}` or a validation list). */
function errorDetail(body: string): string {
  let detail: unknown;
  try {
    detail = JSON.parse(body)?.detail;
  } catch {
    // Not JSON: fall through to the raw text.
  }
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((item: unknown) => (item && typeof item === "object" && "msg" in item ? String(item.msg) : ""))
      .join("; ");
  }
  if (detail && typeof detail === "object" && "message" in detail) return String(detail.message);
  return body.trim().slice(0, 300);
}

/** Maps the API response to our Transcript (segments built from the words like whisper's) and the speaker turns. */
export function mapElevenLabsResponse(
  response: ApiTranscript,
  requestedLanguage: string,
  duration: number,
): { transcript: Transcript; turns: Turn[]; warnings: string[] } {
  const warnings: string[] = [];
  const spoken = (response.words ?? []).filter((row) => row.type === "word" && row.text.trim().length > 0);
  if (spoken.length === 0) warnings.push("ElevenLabs found no speech in the audio");

  const raw = response.language_code?.toLowerCase() ?? "";
  const language = ISO3_TO_ISO1[raw] ?? (raw || (requestedLanguage === "auto" ? "en" : requestedLanguage));
  const noSpaces = NO_SPACE_LANGUAGES[language] === true;

  // Anonymous ids ("speaker_0", ...) become 0, 1, ... in order of first appearance.
  const ids = new Map<string, number>();
  const rows = spoken.map((row, index) => {
    const id = row.speaker_id ?? "speaker_0";
    if (!ids.has(id)) ids.set(id, ids.size);
    const start = row.start ?? row.end ?? 0;
    const word: Word = { text: row.text.trim(), start, end: row.end ?? start };
    return { word, speaker: ids.get(id)!, index };
  });
  // Times come back sorted, but a start may equal the previous end or a null may have been filled in.
  const words = rows.map((row) => row.word);
  fitToTimeline(words, duration);

  const turns: Turn[] = [];
  for (const { word, speaker } of rows) {
    const last = turns.at(-1);
    if (last && last.speaker === speaker && word.start - last.end <= TURN_GAP_SECONDS) {
      last.end = Math.max(last.end, word.end);
    } else {
      turns.push({ start: word.start, end: word.end, speaker });
    }
  }

  // A sentence never spans two voices, so captions and the planner read one speaker per segment.
  const segments: Segment[] = [];
  let run: Word[] = [];
  let runSpeaker = -1;
  const flush = () => {
    if (run.length > 0) segments.push(...sentenceSegments(run, noSpaces));
    run = [];
  };
  for (const { word, speaker } of rows) {
    if (speaker !== runSpeaker) flush();
    runSpeaker = speaker;
    run.push(word);
  }
  flush();

  // Sounds (laughter, applause, ...) stay out of the words and captions; they are read as events.
  const audioEvents = cleanAudioEvents(
    (response.words ?? []).flatMap((row) => {
      if (row.type !== "audio_event") return [];
      const start = row.start ?? row.end;
      return start == null ? [] : [{ start, end: row.end ?? start, label: normalizeAudioLabel(row.text) }];
    }),
    duration,
  );

  return {
    transcript: {
      language,
      model: ELEVENLABS_STT_MODEL,
      segments,
      ...(audioEvents.length > 0 ? { audioEvents } : {}),
    },
    turns,
    warnings,
  };
}

/**
 * Transcribes `audioPath` with ElevenLabs, diarized, with word timestamps. The result replaces whisper's
 * transcript. `language` is a code like "en" or "auto" (detect). Throws when no API key is set.
 */
export async function transcribeWithElevenLabs(
  input: { audioPath: string; language: string; duration: number },
  report?: (progress: number, message?: string) => void,
  signal?: AbortSignal,
): Promise<{ transcript: Transcript; turns: Turn[]; warnings: string[] }> {
  const key = elevenLabsKey();
  if (!key) {
    throw new Error("No ElevenLabs API key. Add one under Settings > Advanced (or set ELEVENLABS_API_KEY).");
  }
  signal?.throwIfAborted();

  const form = new FormData();
  form.append("model_id", ELEVENLABS_STT_MODEL);
  form.append("diarize", "true");
  form.append("timestamps_granularity", "word");
  // Laughter, screams and the like come back as separate `audio_event` rows, never as caption words.
  form.append("tag_audio_events", "true");
  if (input.language && input.language !== "auto") form.append("language_code", input.language);
  form.append("file", Bun.file(input.audioPath), "audio.wav");

  report?.(0.05, "Uploading audio to ElevenLabs");
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${apiBase()}/v1/speech-to-text`, {
    method: "POST",
    headers: { "xi-api-key": key },
    body: form,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = await response.text();
  signal?.throwIfAborted();
  if (!response.ok) {
    const detail = errorDetail(body);
    const hint = response.status === 401 ? " (the API key was rejected)" : "";
    throw new Error(`ElevenLabs speech-to-text failed: HTTP ${response.status}${hint}${detail ? `: ${detail}` : ""}`);
  }

  report?.(0.95, "Reading the ElevenLabs transcript");
  let parsed: ApiTranscript;
  try {
    parsed = JSON.parse(body) as ApiTranscript;
  } catch {
    throw new Error(`ElevenLabs returned an unreadable response: ${body.slice(0, 200)}`);
  }
  const result = mapElevenLabsResponse(parsed, input.language, input.duration);
  report?.(1);
  return result;
}
