import { stat } from "node:fs/promises";
import { basename } from "node:path";

import { BIN, MODELS, SPEAKER_MODELS } from "./config";
import { videoEncoderArgs } from "./encoder";
import { run } from "./exec";
import { advancedSpeakers } from "./settings";

export interface DepStatus {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export const BINARY_FORMULAS: Record<string, string> = {
  ffmpeg: "ffmpeg",
  ffprobe: "ffmpeg",
  "yt-dlp": "yt-dlp",
  "whisper-cli": "whisper-cpp",
};

/** Fix for a missing tool: Homebrew where it is installed, otherwise the `setup` downloads. */
function installHint(name: string): string {
  if (process.platform !== "darwin") return "bun run setup";
  if (Bun.which("brew")) return `brew install ${BINARY_FORMULAS[name] ?? name}`;
  // whisper.cpp has no macOS download, so `setup` can only install it through Homebrew.
  return name === "whisper-cli" ? "install Homebrew (https://brew.sh), then run bun run setup" : "bun run setup";
}

const BINARIES: { name: string; binary: () => string; versionArgs: string[] }[] = [
  { name: "ffmpeg", binary: () => BIN.ffmpeg, versionArgs: ["-version"] },
  { name: "ffprobe", binary: () => BIN.ffprobe, versionArgs: ["-version"] },
  { name: "yt-dlp", binary: () => BIN.ytDlp, versionArgs: ["--version"] },
  { name: "whisper-cli", binary: () => BIN.whisper, versionArgs: ["--version"] },
];

async function binaryStatus(name: string, binary: string, versionArgs: string[]): Promise<DepStatus> {
  try {
    const { stdout, stderr } = await run(binary, versionArgs);
    const detail = `${stdout}${stderr}`.trim().split("\n")[0]?.trim() || "installed";
    return { name, ok: true, detail };
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { name, ok: false, detail: detail ?? "not found", fix: installHint(name) };
  }
}

/** The ffmpeg build must be able to encode H.264 (libx264 or a platform encoder), or no clip can be rendered. */
async function ffmpegStatus(binary: string): Promise<DepStatus> {
  const status = await binaryStatus("ffmpeg", binary, ["-version"]);
  if (!status.ok) return status;
  try {
    const args = await videoEncoderArgs();
    return { ...status, detail: `${status.detail} [H.264: ${args[1]}]` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...status, ok: false, detail, fix: installHint("ffmpeg") };
  }
}

async function modelStatus(path: string): Promise<DepStatus> {
  const name = basename(path);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size === 0) return { name, ok: false, detail: "missing", fix: "bun run setup" };
  return { name, ok: true, detail: `${(info.size / 1024 / 1024).toFixed(1)} MB` };
}

/** The local speaker diarizer's model files (Advanced mode, `advSpeakers: "local"`). */
export async function speakerModelStatuses(): Promise<DepStatus[]> {
  return Promise.all([SPEAKER_MODELS.segmentation.path, SPEAKER_MODELS.embedding.path].map(modelStatus));
}

/** ffmpeg, ffprobe, yt-dlp, whisper-cli + the model files. Never throws. */
export async function checkDeps(): Promise<DepStatus[]> {
  const binaries = await Promise.all(
    BINARIES.map((bin) =>
      bin.name === "ffmpeg" ? ffmpegStatus(bin.binary()) : binaryStatus(bin.name, bin.binary(), bin.versionArgs),
    ),
  );
  const models = await Promise.all(Object.values(MODELS).map((model) => modelStatus(model.path)));
  // Only a user who chose local speaker labels needs these; everyone else is not told about them.
  const speakers = advancedSpeakers() === "local" ? await speakerModelStatuses() : [];
  return [...binaries, ...models, ...speakers];
}
