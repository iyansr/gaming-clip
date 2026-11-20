import { stat } from "node:fs/promises";

import { SPEAKER_MODELS, whisperModelFile } from "./config";
import { getSettings, WHISPER_MODELS, whisperModelInstalled } from "./settings";
import { downloadFile, installSpeakerModels } from "./setup";
import { ConflictError, listProjects, ValidationError } from "./store";

export interface WhisperModelStatus {
  name: string;
  /** Bytes: the catalog size, or the file size for an installed model outside the catalog; null when unknown. */
  size: number | null;
  installed: boolean;
  selected: boolean;
  downloading: { received: number; total: number } | null;
  /** Why the last download of this model failed, until the next attempt. */
  error: string | null;
}

/** Models being downloaded right now; the bytes received are the size of the `.part` file `downloadFile` streams into. */
const downloads = new Set<string>();
const failures = new Map<string, string>();

async function fileSize(path: string): Promise<number | null> {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? info.size : null;
}

export async function listWhisperModels(): Promise<WhisperModelStatus[]> {
  const selected = getSettings().values.whisperModel;
  const names = WHISPER_MODELS.map((model) => model.name);
  // A model chosen through WHISPER_MODEL can be any name whisper.cpp ships, not only the catalog.
  if (!names.includes(selected)) names.push(selected);
  return Promise.all(
    names.map(async (name): Promise<WhisperModelStatus> => {
      const { path } = whisperModelFile(name);
      const size = await fileSize(path);
      const catalogSize = WHISPER_MODELS.find((model) => model.name === name)?.size ?? null;
      return {
        name,
        size: catalogSize ?? size,
        installed: size !== null && size > 0,
        selected: name === selected,
        downloading: downloads.has(name)
          ? { received: (await fileSize(`${path}.part`)) ?? 0, total: catalogSize ?? 0 }
          : null,
        error: failures.get(name) ?? null,
      };
    }),
  );
}

/** Starts a background download of a catalog model; progress shows in `listWhisperModels`. */
export async function startWhisperDownload(name: string): Promise<void> {
  if (!WHISPER_MODELS.some((model) => model.name === name))
    throw new ValidationError(`Unknown whisper model "${name}"`);
  if (downloads.size > 0) throw new ConflictError("Another model is already downloading. Wait for it to finish.");
  if (await whisperModelInstalled(name)) throw new ConflictError(`The "${name}" model is already downloaded`);
  const running = (await listProjects()).filter((project) => project.stages.transcribe.status === "running");
  if (running.length > 0)
    throw new ConflictError("A transcription is running. Wait for it to finish before downloading a model.");

  const { path, url } = whisperModelFile(name);
  failures.delete(name);
  downloads.add(name);
  downloadFile(url, path, `ggml-${name}.bin`)
    .catch((error: unknown) => failures.set(name, error instanceof Error ? error.message : String(error)))
    .finally(() => downloads.delete(name));
}

export interface SpeakerModelStatus {
  /** Both files of the local speaker diarizer are on disk. */
  installed: boolean;
  /** Bytes of both files together (what the download adds up to once installed); null until then. */
  size: number | null;
  /** Bytes received so far across the file being downloaded; `total` is unknown (0) for the archive. */
  downloading: { received: number; total: number } | null;
  /** Why the last download failed, until the next attempt. */
  error: string | null;
}

let speakerDownloading = false;
let speakerFailure: string | null = null;

/** Status of the local speaker diarizer's models (Advanced mode, speakers = local). */
export async function speakerModelStatus(): Promise<SpeakerModelStatus> {
  const { segmentation, embedding } = SPEAKER_MODELS;
  const [segSize, embSize] = await Promise.all([fileSize(segmentation.path), fileSize(embedding.path)]);
  const installed = (segSize ?? 0) > 0 && (embSize ?? 0) > 0;
  let downloading: SpeakerModelStatus["downloading"] = null;
  if (speakerDownloading) {
    const parts = await Promise.all([
      fileSize(`${segmentation.path}.staging/segmentation.tar.bz2.part`),
      fileSize(`${embedding.path}.part`),
    ]);
    downloading = { received: parts.reduce<number>((sum, size) => sum + (size ?? 0), 0), total: 0 };
  }
  return {
    installed,
    size: installed ? (segSize ?? 0) + (embSize ?? 0) : null,
    downloading,
    error: speakerFailure,
  };
}

/** Starts a background download of the speaker diarizer's models; progress shows in `speakerModelStatus`. */
export async function startSpeakerModelDownload(): Promise<void> {
  if (speakerDownloading || downloads.size > 0)
    throw new ConflictError("Another model is already downloading. Wait for it to finish.");
  if ((await speakerModelStatus()).installed) throw new ConflictError("The speaker models are already downloaded");
  speakerFailure = null;
  speakerDownloading = true;
  installSpeakerModels(() => {})
    .catch((error: unknown) => {
      speakerFailure = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      speakerDownloading = false;
    });
}
