/**
 * Worker thread that runs sherpa-onnx speaker diarization. `OfflineSpeakerDiarization.process` is synchronous
 * and takes minutes on a long recording; run on the server's main thread it would freeze every request.
 * (The addon also exports an async variant, but calling it from Bun 1.4.4 crashes the process.)
 */
import sherpa, { type SpeakerSegment } from "sherpa-onnx-node";

declare const self: Worker;

const SAMPLE_RATE = 16000;
/** An embedding is taken from at most this much of one speaker's audio (their longest turns first). */
const EMBED_SECONDS = 20;
const MIN_EMBED_SECONDS = 1;

export interface DiarizeJob {
  segmentationModel: string;
  embeddingModel: string;
  threads: number;
  /** Cosine-distance threshold of the clustering: larger means fewer speakers. */
  threshold: number;
  samples: Float32Array;
  /** Also return one embedding per speaker, so chunks can be matched to each other. */
  embed: boolean;
}

export type DiarizeResult =
  | { ok: true; segments: SpeakerSegment[]; embeddings: Record<number, Float32Array> }
  | { ok: false; error: string };

function speakerEmbeddings(job: DiarizeJob, segments: SpeakerSegment[]): Record<number, Float32Array> {
  const extractor = new sherpa.SpeakerEmbeddingExtractor({ model: job.embeddingModel, numThreads: job.threads });
  const bySpeaker = new Map<number, SpeakerSegment[]>();
  for (const segment of segments) bySpeaker.set(segment.speaker, [...(bySpeaker.get(segment.speaker) ?? []), segment]);
  const embeddings: Record<number, Float32Array> = {};
  for (const [speaker, turns] of bySpeaker) {
    const parts: Float32Array[] = [];
    let seconds = 0;
    for (const turn of turns.toSorted((a, b) => b.end - b.start - (a.end - a.start))) {
      if (seconds >= EMBED_SECONDS) break;
      const from = Math.max(0, Math.floor(turn.start * SAMPLE_RATE));
      const to = Math.min(job.samples.length, Math.ceil(turn.end * SAMPLE_RATE));
      const part = job.samples.subarray(from, Math.min(to, from + Math.ceil((EMBED_SECONDS - seconds) * SAMPLE_RATE)));
      parts.push(part);
      seconds += part.length / SAMPLE_RATE;
    }
    if (seconds < MIN_EMBED_SECONDS) continue;
    const joined = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.length;
    }
    const stream = extractor.createStream();
    stream.acceptWaveform({ samples: joined, sampleRate: SAMPLE_RATE });
    embeddings[speaker] = new Float32Array(extractor.compute(stream));
  }
  return embeddings;
}

self.onmessage = (event: MessageEvent<DiarizeJob>) => {
  const job = event.data;
  try {
    const diarization = new sherpa.OfflineSpeakerDiarization({
      segmentation: { pyannote: { model: job.segmentationModel }, numThreads: job.threads },
      embedding: { model: job.embeddingModel, numThreads: job.threads },
      clustering: { numClusters: -1, threshold: job.threshold },
      minDurationOn: 0.2,
      minDurationOff: 0.5,
    });
    const segments = diarization.process(job.samples).map(({ start, end, speaker }) => ({ start, end, speaker }));
    const embeddings = job.embed ? speakerEmbeddings(job, segments) : {};
    postMessage({ ok: true, segments, embeddings } satisfies DiarizeResult);
  } catch (error) {
    postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies DiarizeResult);
  }
};
