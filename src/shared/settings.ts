/** Most clips the renderer works on at once (Settings > Rendering). Shared so the UI and the API validation agree. */
export const MAX_RENDER_JOBS = 4;
/** Longest saved guidance text of the highlight and post-text prompts (Settings > Prompts). */
export const MAX_PROMPT_CHARS = 6000;
/**
 * Thinking level of an AI task that supports one (Settings > AI: find moments, AI edit). "auto" sends nothing, so the
 * model or app default applies; the other levels map to each transport's own reasoning-effort option.
 */
export const LLM_EFFORTS = ["auto", "low", "medium", "high", "max"] as const;
export type LlmEffort = (typeof LLM_EFFORTS)[number];
/** Characters allowed in a model name: it can reach a shell command line (AI app presets), so no shell syntax. */
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
/** Loudness the Advanced quality checks expect (Settings > Advanced), in LUFS. -14 is documented by Spotify only. */
export const DEFAULT_LOUDNESS_TARGET = -14;
export const LOUDNESS_TARGET_RANGE = { min: -30, max: -5 } as const;
/** Diarizer of the Advanced speakers feature: "local" = sherpa-onnx, "elevenlabs" = hosted speech-to-text. */
export const SPEAKER_ENGINES = ["off", "local", "elevenlabs"] as const;
export type SpeakerEngine = (typeof SPEAKER_ENGINES)[number];
