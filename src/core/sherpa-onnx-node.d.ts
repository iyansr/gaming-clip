/** The part of sherpa-onnx-node (a CommonJS native addon without type declarations) that diarize.ts uses. */
declare module "sherpa-onnx-node" {
  export interface SpeakerSegment {
    start: number;
    end: number;
    /** 0-based anonymous speaker index. */
    speaker: number;
  }

  export interface OfflineSpeakerDiarizationConfig {
    segmentation: { pyannote: { model: string }; numThreads?: number };
    embedding: { model: string; numThreads?: number };
    clustering: { numClusters: number; threshold: number };
    minDurationOn?: number;
    minDurationOff?: number;
  }

  export class OfflineSpeakerDiarization {
    constructor(config: OfflineSpeakerDiarizationConfig);
    readonly sampleRate: number;
    /** Synchronous: blocks the calling thread until the whole audio is done. */
    process(samples: Float32Array): SpeakerSegment[];
  }

  export interface Stream {
    acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void;
  }

  export class SpeakerEmbeddingExtractor {
    constructor(config: { model: string; numThreads?: number });
    createStream(): Stream;
    compute(stream: Stream): Float32Array;
  }

  const sherpa: {
    OfflineSpeakerDiarization: typeof OfflineSpeakerDiarization;
    SpeakerEmbeddingExtractor: typeof SpeakerEmbeddingExtractor;
  };
  export default sherpa;
}
