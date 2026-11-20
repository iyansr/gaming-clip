/**
 * Who said what (Advanced mode, speakers feature). Two engines produce anonymous speaker turns: sherpa-onnx
 * running locally (pyannote segmentation + speaker embeddings) or ElevenLabs speech-to-text. `resolveSpeakers`
 * then puts the turns onto the transcript's words and decides which anonymous voice is the streamer.
 */
import { cpus } from "node:os";

import type { Rect, Speaker, Transcript, Word } from "../shared/types";
import { SPEAKER_MODELS } from "./config";
import type { DiarizeJob, DiarizeResult } from "./diarize-worker";
import { transcribeWithElevenLabs } from "./elevenlabs";
import { mouthWindows, sampleMouth, streamerByMouth, type Turn } from "./mouth";

export type { Turn } from "./mouth";

type Report = (progress: number, message?: string) => void;

export interface DiarizeInput {
  audioPath: string;
  transcript: Transcript;
  language: string;
  duration: number;
}

export interface DiarizeResultOf {
  transcript: Transcript;
  turns: Turn[];
  warnings: string[];
}

const SAMPLE_RATE = 16000;
/** Longer audio is diarized in equal chunks of at most this long (a chunk is held as 4-byte floats in memory). */
const MAX_CHUNK_SECONDS = 2400;
/**
 * Clustering threshold; larger gives fewer speakers. sherpa-onnx's examples use 0.5, which splits the four
 * speakers of its test recording into eight; 0.8 and 0.9 find exactly four.
 */
const CLUSTER_THRESHOLD = 0.8;
/**
 * Two voices are one person when the cosine similarity of their speaker embeddings is at least this. Used to
 * link voices across chunks and to merge a voice the clustering split in two. Measured on three 10-minute
 * excerpts of gameplay streams: at the clustering threshold alone, 41 to 63 voices came out of what is mostly one
 * streamer; merging at 0.5 leaves 22 to 33, and the words still called "other" are the ones with a quiet facecam
 * mouth (see `resolveSpeakers`). 0.6 leaves more splits (the streamer's lines stay "other"), 0.4 starts
 * merging a real second voice into the streamer in one excerpt.
 */
const VOICE_MERGE_SIMILARITY = 0.5;
/** Turns of one voice closer together than this are merged (also across a chunk cut). */
const MERGE_GAP_SECONDS = 0.5;
/** A word that falls in no turn still takes the voice of a turn this close to it. */
const NEAR_SECONDS = 0.3;
/** Without mouth evidence, a local voice that talks less than this in the whole recording is not labelled "other". */
const MIN_LOCAL_SPEAKER_SECONDS = 3;
/**
 * Without mouth evidence, a local run that still has more voices than this (after merging alike ones) is not
 * believed: on 10-minute gameplay excerpts it gave 13 to 33 voices for what is one streamer plus game audio,
 * while sherpa's own 4-speaker test recording gives 4. Then only the streamer guess is labelled.
 */
const MAX_TRUSTED_LOCAL_VOICES = 6;

/** Where the 16 kHz mono s16 samples start in the file, and how many there are. */
async function wavSamples(path: string): Promise<{ offset: number; count: number }> {
  const file = Bun.file(path);
  const head = new DataView(await file.slice(0, 4096).arrayBuffer());
  const tag = (at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => head.getUint8(at + i)));
  if (head.byteLength < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error(`${path} is not a WAV file`);
  let at = 12;
  let formatOk = false;
  while (at + 8 <= head.byteLength) {
    const size = head.getUint32(at + 4, true);
    if (tag(at) === "fmt ") {
      const channels = head.getUint16(at + 10, true);
      const rate = head.getUint32(at + 12, true);
      const bits = head.getUint16(at + 22, true);
      formatOk = channels === 1 && rate === SAMPLE_RATE && bits === 16;
    } else if (tag(at) === "data") {
      if (!formatOk) throw new Error(`${path} must be 16 kHz mono 16-bit PCM`);
      // A streamed WAV can carry a 0 or 0xFFFFFFFF size; the file length is the truth then.
      const available = file.size - (at + 8);
      return { offset: at + 8, count: Math.floor((size > 0 && size <= available ? size : available) / 2) };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`${path} has no audio data`);
}

async function readChunk(path: string, wav: { offset: number }, from: number, to: number): Promise<Float32Array> {
  const bytes = await Bun.file(path)
    .slice(wav.offset + from * 2, wav.offset + to * 2)
    .arrayBuffer();
  const pcm = new Int16Array(bytes, 0, Math.floor(bytes.byteLength / 2));
  const samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i]! / 32768;
  return samples;
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

/** The speaker embedding of one voice: the mean over its speech, weighted by seconds. */
export interface Voice {
  embedding: Float32Array;
  weight: number;
}

/** Folds `embedding` (of `weight` seconds) into `voice` in place. */
function blend(voice: Voice, embedding: Float32Array, weight: number): void {
  const total = voice.weight + weight;
  for (let i = 0; i < voice.embedding.length; i++) {
    voice.embedding[i] = (voice.embedding[i]! * voice.weight + embedding[i]! * weight) / total;
  }
  voice.weight = total;
}

/**
 * Merges voices whose embeddings are alike (cosine similarity >= `minSimilarity`), most alike pair first, each
 * merged voice being the weighted mean of its parts. Voices without an embedding (too little speech to measure)
 * stay as they are. Returns the turns under the surviving ids.
 */
export function mergeVoices(turns: Turn[], voices: Map<number, Voice>, minSimilarity: number): Turn[] {
  const groups = new Map<number, { members: number[]; voice: Voice }>();
  for (const [id, voice] of voices) {
    groups.set(id, { members: [id], voice: { embedding: Float32Array.from(voice.embedding), weight: voice.weight } });
  }
  for (;;) {
    let best: { a: number; b: number; similarity: number } | undefined;
    const ids = [...groups.keys()];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const similarity = cosine(groups.get(ids[i]!)!.voice.embedding, groups.get(ids[j]!)!.voice.embedding);
        if (similarity >= minSimilarity && (!best || similarity > best.similarity)) {
          best = { a: ids[i]!, b: ids[j]!, similarity };
        }
      }
    }
    if (!best) break;
    const kept = groups.get(best.a)!;
    const absorbed = groups.get(best.b)!;
    blend(kept.voice, absorbed.voice.embedding, absorbed.voice.weight);
    kept.members.push(...absorbed.members);
    groups.delete(best.b);
  }
  const survivor = new Map<number, number>();
  for (const [id, group] of groups) for (const member of group.members) survivor.set(member, id);
  return mergeTurns(turns.map((turn) => ({ ...turn, speaker: survivor.get(turn.speaker) ?? turn.speaker })));
}

/** Sorts turns, joins consecutive turns of one voice that nearly touch, and renumbers nothing. */
export function mergeTurns(turns: Turn[], gap = MERGE_GAP_SECONDS): Turn[] {
  const merged: Turn[] = [];
  for (const turn of turns.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = merged.findLast((candidate) => candidate.speaker === turn.speaker);
    if (previous && turn.start - previous.end <= gap) previous.end = Math.max(previous.end, turn.end);
    else merged.push({ ...turn });
  }
  return merged;
}

export interface LocalDiarizeOptions {
  /** Test seam: cut the audio into chunks of this many seconds instead of `MAX_CHUNK_SECONDS`. */
  chunkSeconds?: number;
  /** Clustering threshold; larger gives fewer speakers. Default `CLUSTER_THRESHOLD`. */
  threshold?: number;
}

/** Local diarization with sherpa-onnx in a worker thread. Speaker ids are 0-based in order of first appearance. */
export async function diarizeLocal(
  audioPath: string,
  report?: Report,
  signal?: AbortSignal,
  options: LocalDiarizeOptions = {},
): Promise<Turn[]> {
  const { segmentation, embedding } = SPEAKER_MODELS;
  for (const model of [segmentation.path, embedding.path]) {
    if (!(await Bun.file(model).exists())) {
      throw new Error(`Speaker model not found at ${model}. Run \`bun run setup\` to download it.`);
    }
  }
  signal?.throwIfAborted();
  const wav = await wavSamples(audioPath);
  if (wav.count === 0) return [];

  const maxChunk = Math.round((options.chunkSeconds ?? MAX_CHUNK_SECONDS) * SAMPLE_RATE);
  const chunks = Math.ceil(wav.count / maxChunk);
  const chunkSamples = Math.ceil(wav.count / chunks);
  const threads = Math.max(1, Math.min(4, cpus().length - 1));

  const worker = new Worker(new URL("./diarize-worker.ts", import.meta.url));
  let rejectPending: ((reason: unknown) => void) | undefined;
  /** Terminating a worker inside a native sherpa call crashes Bun, so a busy worker is stopped when its job ends. */
  let busy = false;
  let released = false;
  const release = () => {
    released = true;
    if (!busy) worker.terminate();
  };
  const onAbort = () => {
    release();
    rejectPending?.(signal?.reason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const diarizeChunk = (samples: Float32Array): Promise<Extract<DiarizeResult, { ok: true }>> => {
    // An abort between chunks terminated the worker already; posting to it would never settle.
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<Extract<DiarizeResult, { ok: true }>>();
    rejectPending = reject;
    busy = true;
    worker.onmessage = (event: MessageEvent<DiarizeResult>) => {
      busy = false;
      if (released) worker.terminate();
      if (event.data.ok) resolve(event.data);
      else reject(new Error(`Speaker diarization failed: ${event.data.error}`));
    };
    worker.onerror = (event) => {
      busy = false;
      reject(new Error(`Speaker diarization crashed: ${event.message}`));
    };
    const job: DiarizeJob = {
      segmentationModel: segmentation.path,
      embeddingModel: embedding.path,
      threads,
      threshold: options.threshold ?? CLUSTER_THRESHOLD,
      samples,
      embed: true,
    };
    worker.postMessage(job, [samples.buffer]);
    return promise;
  };

  try {
    // An abort that came in before the listener was registered fires no event.
    signal?.throwIfAborted();
    const turns: Turn[] = [];
    /** Voices met so far, by global id: their embedding (weighted by seconds of speech) and the weight. */
    const voices = new Map<number, Voice>();
    let nextId = 0;
    for (let chunk = 0; chunk < chunks; chunk++) {
      report?.(chunk / chunks, chunks > 1 ? `Finding speakers (${chunk + 1}/${chunks})` : "Finding speakers");
      const from = chunk * chunkSamples;
      const samples = await readChunk(audioPath, wav, from, Math.min(wav.count, from + chunkSamples));
      const result = await diarizeChunk(samples);
      signal?.throwIfAborted();

      // Voices of this chunk are matched to those of the earlier chunks only; same-chunk voices are the
      // diarizer's own decision, merged afterwards by `mergeVoices`.
      const earlier = [...voices];
      const mapping = new Map<number, number>();
      for (const local of new Set(result.segments.map((segment) => segment.speaker))) {
        const embedded = result.embeddings[local];
        const weight = result.segments
          .filter((segment) => segment.speaker === local)
          .reduce((sum, segment) => sum + segment.end - segment.start, 0);
        const match = embedded
          ? earlier
              .map(([id, voice]) => ({ id, similarity: cosine(voice.embedding, embedded) }))
              .filter((candidate) => candidate.similarity >= VOICE_MERGE_SIMILARITY)
              .toSorted((a, b) => b.similarity - a.similarity)[0]
          : undefined;
        const id = match?.id ?? nextId++;
        mapping.set(local, id);
        const known = voices.get(id);
        if (!embedded) continue;
        if (known) blend(known, embedded, weight);
        else voices.set(id, { embedding: Float32Array.from(embedded), weight });
      }
      const offset = from / SAMPLE_RATE;
      for (const segment of result.segments) {
        turns.push({
          start: segment.start + offset,
          end: segment.end + offset,
          speaker: mapping.get(segment.speaker)!,
        });
      }
    }
    report?.(1);
    return renumber(mergeVoices(mergeTurns(turns), voices, VOICE_MERGE_SIMILARITY));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    release();
  }
}

/** Speaker ids 0, 1, ... in order of first appearance. */
function renumber(turns: Turn[]): Turn[] {
  const ids = new Map<number, number>();
  return turns.map((turn) => {
    if (!ids.has(turn.speaker)) ids.set(turn.speaker, ids.size);
    return { ...turn, speaker: ids.get(turn.speaker)! };
  });
}

/**
 * Finds the speakers. For "elevenlabs" the returned transcript replaces whisper's (its words come from
 * ElevenLabs, with their own timings); for "local" it is the transcript that was passed in, unchanged.
 */
export async function diarizeAudio(
  engine: "local" | "elevenlabs",
  input: DiarizeInput,
  report?: Report,
  signal?: AbortSignal,
): Promise<DiarizeResultOf> {
  if (engine === "elevenlabs") {
    return transcribeWithElevenLabs(
      { audioPath: input.audioPath, language: input.language, duration: input.duration },
      report,
      signal,
    );
  }
  const turns = await diarizeLocal(input.audioPath, report, signal);
  const warnings = turns.length === 0 ? ["No speech was found, so no speakers were labelled"] : [];
  return { transcript: input.transcript, turns, warnings };
}

/**
 * The speaker of each word: the turn that overlaps it most, else the nearest turn within NEAR_SECONDS, else
 * undefined. `words` need not be sorted; the result is parallel to it.
 */
export function assignSpeakers(words: Word[], turns: Turn[]): (number | undefined)[] {
  const sorted = turns.toSorted((a, b) => a.start - b.start);
  // reach[i]: the latest end among turns 0..i, so a backwards scan can stop once nothing earlier can still reach.
  const reach: number[] = [];
  let latest = -Infinity;
  for (const turn of sorted) {
    latest = Math.max(latest, turn.end);
    reach.push(latest);
  }
  return words.map((word) => {
    // Last turn that starts before the word (plus the tolerance) ends.
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle]!.start < word.end + NEAR_SECONDS) low = middle + 1;
      else high = middle;
    }
    let best: { speaker: number; overlap: number; distance: number } | undefined;
    for (let i = low - 1; i >= 0 && reach[i]! > word.start - NEAR_SECONDS; i--) {
      const turn = sorted[i]!;
      const overlap = Math.min(turn.end, word.end) - Math.max(turn.start, word.start);
      const distance = Math.max(0, turn.start - word.end, word.start - turn.end);
      if (overlap <= 0 && distance > NEAR_SECONDS) continue;
      const candidate = { speaker: turn.speaker, overlap: Math.max(0, overlap), distance };
      if (
        !best ||
        candidate.overlap > best.overlap ||
        (candidate.overlap === best.overlap && candidate.distance < best.distance)
      ) {
        best = candidate;
      }
    }
    return best?.speaker;
  });
}

/** Seconds of speech per anonymous speaker. */
export function talkTime(turns: Turn[]): Map<number, number> {
  const talk = new Map<number, number>();
  for (const turn of turns) talk.set(turn.speaker, (talk.get(turn.speaker) ?? 0) + turn.end - turn.start);
  return talk;
}

/** The speaker with the most talk time (the lowest id on a tie), or undefined without turns. */
export function streamerByTalkTime(turns: Turn[]): number | undefined {
  return [...talkTime(turns)].toSorted((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
}

export interface ResolveInput {
  sourcePath: string;
  webcam: Rect | null;
  transcript: Transcript;
  turns: Turn[];
  engine: "local" | "elevenlabs";
}

/**
 * Labels words "streamer" or "other" and sets `transcript.speakers`. The streamer is every voice that coincides
 * with mouth movement in the facecam (the local diarizer often splits one person into several voices); without a
 * facecam, a readable face or a clear signal it is the voice that talks most. Better silent than wrong, so a
 * word stays unlabelled when it lies outside every turn, or when the voice is a local one nobody can vouch for:
 * with mouth evidence only voices judged against a still mouth are "other"; without it, voices are "other" only
 * if the run found at most `MAX_TRUSTED_LOCAL_VOICES` of them and the voice spoke `MIN_LOCAL_SPEAKER_SECONDS`.
 * ElevenLabs voices are trusted. Returns a new transcript.
 */
export async function resolveSpeakers(
  input: ResolveInput,
  report?: Report,
  signal?: AbortSignal,
): Promise<{ transcript: Transcript; warnings: string[] }> {
  const { transcript, turns, engine } = input;
  const warnings: string[] = [];
  const talk = talkTime(turns);
  if (talk.size === 0) {
    warnings.push("No speech turns were found, so no speakers were labelled");
    return { transcript, warnings };
  }

  let streamers = new Set([streamerByTalkTime(turns)!]);
  let streamerBy: "mouth" | "talk-time" = "talk-time";
  /** Voices of a local run that may be called "other"; null means every voice that is not a streamer. */
  let others: Set<number> | null = null;
  if (talk.size > 1 && input.webcam) {
    report?.(0.1, "Watching the facecam");
    try {
      const samples = await sampleMouth(input.sourcePath, input.webcam, mouthWindows(turns), signal);
      const verdict = streamerByMouth(samples, turns);
      if (verdict.streamers.length > 0) {
        streamers = new Set(verdict.streamers);
        streamerBy = "mouth";
        // A local voice is "other" only when its speech coincided with a still mouth: the diarizer splits one
        // streamer into many voices, and a voice nobody could judge is more likely one of those pieces.
        others = new Set(verdict.judged.filter((speaker) => !streamers.has(speaker)));
      } else {
        warnings.push(
          samples.length === 0
            ? "No face was found in the facecam, so the voice that talks most is taken as the streamer"
            : "The facecam mouth did not single out a voice, so the voice that talks most is taken as the streamer",
        );
      }
    } catch (error) {
      signal?.throwIfAborted();
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      warnings.push(`The facecam check failed (${reason}); the voice that talks most is taken as the streamer`);
    }
  } else if (talk.size > 1) {
    warnings.push("No facecam, so the voice that talks most is taken as the streamer");
  }

  // Without mouth evidence, "other" rests on the diarizer alone, which over-splits gameplay audio into dozens of voices.
  const trustTalkTime = talk.size <= MAX_TRUSTED_LOCAL_VOICES;
  if (engine === "local" && !others && !trustTalkTime) {
    warnings.push(
      `${talk.size} voices were found, too many to tell apart, so only the voice that talks most is labelled (as the streamer)`,
    );
  }
  const allWords = transcript.segments.flatMap((segment) => segment.words);
  const speakers = assignSpeakers(allWords, turns);
  const label = new Map<Word, Speaker>();
  allWords.forEach((word, index) => {
    const speaker = speakers[index];
    if (speaker === undefined) return;
    if (streamers.has(speaker)) label.set(word, "streamer");
    else if (engine === "elevenlabs") label.set(word, "other");
    else if (others ? others.has(speaker) : trustTalkTime && talk.get(speaker)! >= MIN_LOCAL_SPEAKER_SECONDS) {
      label.set(word, "other");
    }
  });
  const labelled: Transcript = {
    ...transcript,
    segments: transcript.segments.map((segment) => ({
      ...segment,
      words: segment.words.map((word) => {
        // A label from an earlier run must not survive when this run leaves the word unlabelled.
        const { speaker: _earlier, ...bare } = word;
        const speaker = label.get(word);
        return speaker ? { ...bare, speaker } : bare;
      }),
    })),
    speakers: { engine, streamerBy, count: talk.size },
  };
  report?.(1);
  return { transcript: labelled, warnings };
}
