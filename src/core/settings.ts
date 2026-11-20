import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  DEFAULT_LOUDNESS_TARGET,
  LLM_EFFORTS,
  LOUDNESS_TARGET_RANGE,
  type LlmEffort,
  MAX_PROMPT_CHARS,
  MAX_RENDER_JOBS,
  MODEL_NAME_PATTERN,
  SPEAKER_ENGINES,
  type SpeakerEngine,
} from "../shared/settings";
import { WORKSPACE_DIR, whisperModelFile } from "./config";
import { DEFAULT_HIGHLIGHT_GUIDANCE, DEFAULT_PLAN_GUIDANCE, DEFAULT_SOCIAL_GUIDANCE } from "./prompts";
import { ConflictError, ValidationError } from "./store";

/**
 * User settings edited in the web UI, persisted in <workspace>/settings.json.
 * Precedence per field: environment variable (including .env) > settings.json > built-in default.
 * Getters read at call time, so a saved change applies without a restart.
 */

export const AI_MODES = ["off", "command", "openai", "anthropic"] as const;
export type AiMode = (typeof AI_MODES)[number];

/**
 * Apps the user can pick instead of typing a command: `llm.ts` runs the command through a shell, so a free-text
 * command stored in settings (or accepted by the API) would turn any request that reaches the server into
 * command execution. A custom command stays possible only through the LLM_COMMAND environment variable.
 */
export const AI_COMMAND_PRESETS = {
  claude: { label: "Claude Code", binary: "claude", command: 'claude -p --tools ""' },
  // `codex exec -` reads the prompt from stdin and prints the final answer on stdout.
  codex: {
    label: "Codex",
    binary: "codex",
    command: "codex exec --skip-git-repo-check --sandbox read-only --ephemeral -",
  },
} as const;
export type AiCommandPreset = keyof typeof AI_COMMAND_PRESETS;

export interface WhisperModelInfo {
  name: string;
  /** Download size in bytes (Hugging Face `ggerganov/whisper.cpp`). */
  size: number;
}

/** Every model has a DTW alignment preset in transcribe.ts (word timestamps need one). */
export const WHISPER_MODELS: WhisperModelInfo[] = [
  { name: "tiny", size: 77_691_713 },
  { name: "tiny-q5_1", size: 32_152_673 },
  { name: "tiny-q8_0", size: 43_537_433 },
  { name: "base", size: 147_951_465 },
  { name: "base-q5_1", size: 59_707_625 },
  { name: "base-q8_0", size: 81_768_585 },
  { name: "small", size: 487_601_967 },
  { name: "small-q5_1", size: 190_085_487 },
  { name: "small-q8_0", size: 264_464_607 },
  { name: "medium", size: 1_533_763_059 },
  { name: "medium-q5_0", size: 539_212_467 },
  { name: "medium-q8_0", size: 823_369_779 },
  { name: "large-v3", size: 3_095_033_483 },
  { name: "large-v3-q5_0", size: 1_081_140_203 },
  { name: "large-v3-turbo", size: 1_624_555_275 },
  { name: "large-v3-turbo-q5_0", size: 574_041_195 },
  { name: "large-v3-turbo-q8_0", size: 874_188_075 },
];

/** A model counts as installed once its file exists and is not empty (downloads land via `.part` + rename). */
export async function whisperModelInstalled(name: string): Promise<boolean> {
  const info = await stat(whisperModelFile(name).path).catch(() => null);
  return Boolean(info?.isFile() && info.size > 0);
}

export const DEFAULT_WHISPER_MODEL = "large-v3-turbo-q5_0";
const DEFAULT_RENDER_JOBS = 2;

export const SETTING_FIELDS = [
  "aiMode",
  "llmCommandPreset",
  "llmModel",
  "llmBaseUrl",
  "llmApiKey",
  "whisperModel",
  "defaultLanguage",
  "renderJobs",
  "highlightPrompt",
  "socialPrompt",
  "highlightModel",
  "autoeditModel",
  "socialModel",
  "highlightEffort",
  "autoeditEffort",
  "advancedMode",
  "advEvents",
  "advQualityChecks",
  "advLoudnessTarget",
  "advSpeakers",
  "advStoryPlan",
  "advReview",
  "advRules",
  "elevenLabsApiKey",
  "planPrompt",
  "planModel",
  "reviewModel",
  "planEffort",
  "reviewEffort",
] as const;
export type SettingField = (typeof SETTING_FIELDS)[number];

export interface SettingValues {
  aiMode: AiMode;
  llmCommandPreset: AiCommandPreset | null;
  llmModel: string;
  llmBaseUrl: string;
  llmApiKey: string;
  whisperModel: string;
  defaultLanguage: string;
  renderJobs: number;
  /** Editable guidance of the highlight prompt; "" = the built-in default. */
  highlightPrompt: string;
  /** Editable guidance of the post-text prompt; "" = the built-in default. */
  socialPrompt: string;
  /** Model overrides per AI task; "" = the default model (`llmModel`). */
  highlightModel: string;
  autoeditModel: string;
  socialModel: string;
  /** Thinking level of the "find moments" and "AI edit" calls; "auto" = the model's or app's default. */
  highlightEffort: LlmEffort;
  autoeditEffort: LlmEffort;
  /** Advanced mode master switch; with it off no Advanced feature runs, whatever its own field says. Read via `advancedOn`. */
  advancedMode: boolean;
  /** Advanced: measure impacts, quiet and frozen ranges of the source and show them to the highlight AI and AI edit. */
  advEvents: boolean;
  /** Advanced: measure each render (flash, black, frozen, loudness, true peak, sound over voice) and report faults. */
  advQualityChecks: boolean;
  /** Integrated loudness the quality checks expect, in LUFS. */
  advLoudnessTarget: number;
  /** Advanced: label who said each word. "local" = sherpa-onnx diarizer, "elevenlabs" = hosted transcript with speakers. */
  advSpeakers: SpeakerEngine;
  /** Advanced: plan the edit as story beats (reordering, treatments) before it renders. Needs the AI. */
  advStoryPlan: boolean;
  /** Advanced: critics and a judge review each render and send faults back to the planner. Needs the AI. */
  advReview: boolean;
  /** Advanced: notes the planner and critics always read (`clip rule add` appends here). */
  advRules: string;
  /** ElevenLabs key for hosted transcription with speakers; never returned by the API. */
  elevenLabsApiKey: string;
  /** Editable guidance of the story planner; "" = the built-in default. */
  planPrompt: string;
  /** Model overrides and thinking levels of the story planner and the review critics; "" / "auto" = defaults. */
  planModel: string;
  reviewModel: string;
  planEffort: LlmEffort;
  reviewEffort: LlmEffort;
}

export type SettingSource = "env" | "settings" | "default";

export interface EffectiveSettings {
  values: SettingValues;
  sources: Record<SettingField, SettingSource>;
  /** Environment variable that decides the field, for fields whose source is "env". */
  envVars: Partial<Record<SettingField, string>>;
}

const DEFAULTS: SettingValues = {
  aiMode: "off",
  llmCommandPreset: null,
  llmModel: "",
  llmBaseUrl: "",
  llmApiKey: "",
  whisperModel: DEFAULT_WHISPER_MODEL,
  defaultLanguage: "auto",
  renderJobs: DEFAULT_RENDER_JOBS,
  highlightPrompt: "",
  socialPrompt: "",
  highlightModel: "",
  autoeditModel: "",
  socialModel: "",
  highlightEffort: "auto",
  autoeditEffort: "auto",
  advancedMode: false,
  advEvents: false,
  advQualityChecks: false,
  advLoudnessTarget: DEFAULT_LOUDNESS_TARGET,
  advSpeakers: "off",
  advStoryPlan: false,
  advReview: false,
  advRules: "",
  elevenLabsApiKey: "",
  planPrompt: "",
  planModel: "",
  reviewModel: "",
  planEffort: "auto",
  reviewEffort: "auto",
};

export const settingsPath = () => join(WORKSPACE_DIR, "settings.json");

const LANGUAGE_PATTERN = /^(auto|[a-z]{2,3})$/;
const MAX_TEXT = 300;

function isAiMode(value: unknown): value is AiMode {
  return typeof value === "string" && (AI_MODES as readonly string[]).includes(value);
}

function isPreset(value: unknown): value is AiCommandPreset {
  return typeof value === "string" && Object.hasOwn(AI_COMMAND_PRESETS, value);
}

function isEffort(value: unknown): value is LlmEffort {
  return typeof value === "string" && (LLM_EFFORTS as readonly string[]).includes(value);
}

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return trimmed;
}

function baseUrl(value: unknown): string {
  const raw = text(value, "llmBaseUrl", 500);
  if (raw === "") return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("llmBaseUrl must be a full web address such as https://api.example.com/v1");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new ValidationError("llmBaseUrl must start with http:// or https://");
  if (url.username || url.password)
    throw new ValidationError("llmBaseUrl must not contain a user name or password; use the API key field");
  return raw.replace(/\/+$/, "");
}

/** Validates one field value (from the API or from the file); the file and the API share the rules. */
function parseField<F extends SettingField>(field: F, value: unknown): SettingValues[F];
function parseField(field: SettingField, value: unknown): SettingValues[SettingField] {
  switch (field) {
    case "aiMode":
      if (!isAiMode(value)) throw new ValidationError(`aiMode must be one of ${AI_MODES.join(", ")}`);
      return value;
    case "llmCommandPreset":
      if (value !== null && !isPreset(value)) {
        throw new ValidationError(
          `llmCommandPreset must be null or one of ${Object.keys(AI_COMMAND_PRESETS).join(", ")}`,
        );
      }
      return value;
    case "llmModel":
      return text(value, field);
    case "llmBaseUrl":
      return baseUrl(value);
    case "llmApiKey":
    case "elevenLabsApiKey":
      if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
      if (value.length > 500 || /[\r\n]/.test(value))
        throw new ValidationError(`${field} must be a single line of at most 500 characters`);
      return value.trim();
    case "whisperModel": {
      if (typeof value !== "string" || !WHISPER_MODELS.some((model) => model.name === value)) {
        throw new ValidationError(
          `whisperModel must be one of ${WHISPER_MODELS.map((model) => model.name).join(", ")}`,
        );
      }
      return value;
    }
    case "defaultLanguage":
      if (typeof value !== "string" || !LANGUAGE_PATTERN.test(value)) {
        throw new ValidationError(`defaultLanguage must be "auto" or a language code like "en"`);
      }
      return value;
    case "highlightPrompt":
    case "planPrompt":
    case "advRules":
    case "socialPrompt":
      return text(value, field, MAX_PROMPT_CHARS);
    case "highlightModel":
    case "autoeditModel":
    case "socialModel":
    case "planModel":
    case "reviewModel": {
      const name = text(value, field);
      if (name !== "" && !MODEL_NAME_PATTERN.test(name)) {
        throw new ValidationError(
          `${field} must be empty (use the default model) or a model name of letters, digits and . _ : / @ + -`,
        );
      }
      return name;
    }
    case "highlightEffort":
    case "autoeditEffort":
    case "planEffort":
    case "reviewEffort":
      if (!isEffort(value)) throw new ValidationError(`${field} must be one of ${LLM_EFFORTS.join(", ")}`);
      return value;
    case "renderJobs":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RENDER_JOBS) {
        throw new ValidationError(`renderJobs must be a whole number from 1 to ${MAX_RENDER_JOBS}`);
      }
      return value;
    case "advancedMode":
    case "advEvents":
    case "advQualityChecks":
      if (typeof value !== "boolean") throw new ValidationError(`${field} must be true or false`);
      return value;
    case "advSpeakers":
      if (typeof value !== "string" || !(SPEAKER_ENGINES as readonly string[]).includes(value)) {
        throw new ValidationError(`advSpeakers must be one of ${SPEAKER_ENGINES.join(", ")}`);
      }
      return value;
    case "advStoryPlan":
    case "advReview":
      if (typeof value !== "boolean") throw new ValidationError(`${field} must be true or false`);
      return value;
    case "advLoudnessTarget":
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < LOUDNESS_TARGET_RANGE.min ||
        value > LOUDNESS_TARGET_RANGE.max
      ) {
        throw new ValidationError(
          `advLoudnessTarget must be a number of LUFS from ${LOUDNESS_TARGET_RANGE.min} to ${LOUDNESS_TARGET_RANGE.max}`,
        );
      }
      return value;
  }
}

type StoredSettings = Partial<Record<SettingField, unknown>>;

function readStored(): StoredSettings {
  let raw: string;
  try {
    raw = readFileSync(settingsPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${settingsPath()} is not valid JSON. Fix it or delete the file to reset your settings.`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`${settingsPath()} must contain a JSON object. Fix it or delete the file to reset your settings.`);
  }
  const stored: StoredSettings = {};
  for (const field of SETTING_FIELDS) {
    const value = (data as Record<string, unknown>)[field];
    if (value === undefined) continue;
    try {
      stored[field] = parseField(field, value);
    } catch (error) {
      throw new Error(
        `${settingsPath()}: ${error instanceof Error ? error.message : String(error)}. Fix it or delete the file.`,
        { cause: error },
      );
    }
  }
  return stored;
}

const envText = (name: string): string => Bun.env[name]?.trim() ?? "";

/** Environment variable that decides the AI mode, or null when the mode comes from settings. */
function aiModeEnv(): { mode: AiMode; envVar: string } | null {
  if (envText("LLM_COMMAND")) return { mode: "command", envVar: "LLM_COMMAND" };
  if (envText("LLM_MODEL"))
    return { mode: envText("LLM_PROVIDER") === "anthropic" ? "anthropic" : "openai", envVar: "LLM_MODEL" };
  return null;
}

/** The environment variable that locks a field, when it is set. */
function lockingEnv(field: SettingField): string | null {
  switch (field) {
    case "aiMode":
      return aiModeEnv()?.envVar ?? null;
    case "llmCommandPreset":
      return envText("LLM_COMMAND") ? "LLM_COMMAND" : null;
    case "llmModel":
      return envText("LLM_MODEL") ? "LLM_MODEL" : null;
    case "llmBaseUrl":
      return envText("LLM_BASE_URL") ? "LLM_BASE_URL" : null;
    case "llmApiKey":
      return envText("LLM_API_KEY") ? "LLM_API_KEY" : null;
    case "elevenLabsApiKey":
      return envText("ELEVENLABS_API_KEY") ? "ELEVENLABS_API_KEY" : null;
    case "whisperModel":
      return envText("WHISPER_MODEL") ? "WHISPER_MODEL" : null;
    case "renderJobs":
      return Number(envText("GCLIP_RENDER_JOBS")) >= 1 ? "GCLIP_RENDER_JOBS" : null;
    case "defaultLanguage":
    case "highlightPrompt":
    case "socialPrompt":
    case "highlightModel":
    case "autoeditModel":
    case "socialModel":
    case "highlightEffort":
    case "autoeditEffort":
    case "advancedMode":
    case "advEvents":
    case "advQualityChecks":
    case "advLoudnessTarget":
    case "advSpeakers":
    case "advStoryPlan":
    case "advReview":
    case "advRules":
    case "planPrompt":
    case "planModel":
    case "reviewModel":
    case "planEffort":
    case "reviewEffort":
      return null;
  }
}

function resolve(stored: StoredSettings): EffectiveSettings {
  const values = { ...DEFAULTS } as Record<SettingField, unknown>;
  const sources = {} as Record<SettingField, SettingSource>;
  const envVars: Partial<Record<SettingField, string>> = {};
  const envValues: Partial<Record<SettingField, unknown>> = {
    aiMode: aiModeEnv()?.mode,
    llmCommandPreset: null,
    llmModel: envText("LLM_MODEL"),
    llmBaseUrl: envText("LLM_BASE_URL").replace(/\/+$/, ""),
    llmApiKey: envText("LLM_API_KEY"),
    elevenLabsApiKey: envText("ELEVENLABS_API_KEY"),
    whisperModel: envText("WHISPER_MODEL"),
    renderJobs: Math.floor(Number(envText("GCLIP_RENDER_JOBS"))),
  };
  for (const field of SETTING_FIELDS) {
    const envVar = lockingEnv(field);
    if (envVar) {
      values[field] = envValues[field];
      sources[field] = "env";
      envVars[field] = envVar;
    } else if (stored[field] !== undefined) {
      values[field] = stored[field];
      sources[field] = "settings";
    } else {
      sources[field] = "default";
    }
  }
  return { values: values as unknown as SettingValues, sources, envVars };
}

/** Effective settings right now (reads settings.json and the environment on every call). */
export function getSettings(): EffectiveSettings {
  return resolve(readStored());
}

export type LlmTask = "highlights" | "autoedit" | "social" | "plan" | "review";

export interface LlmConfig {
  mode: AiMode;
  /** Shell command for mode "command": LLM_COMMAND, or the chosen preset's command with the task's model/effort options. */
  command: string;
  provider: "openai" | "anthropic";
  baseUrl: string;
  apiKey: string;
  /** The task's model override when set, else the default model. */
  model: string;
  /** Thinking level for this call; "auto" for tasks without a thinking setting ("social", no task). */
  effort: LlmEffort;
}

/** Which settings hold each task's model override and thinking level (null: the task has no thinking setting). */
const TASK_FIELDS = {
  highlights: { model: "highlightModel", effort: "highlightEffort" },
  autoedit: { model: "autoeditModel", effort: "autoeditEffort" },
  social: { model: "socialModel", effort: null },
  plan: { model: "planModel", effort: "planEffort" },
  review: { model: "reviewModel", effort: "reviewEffort" },
} as const satisfies Record<LlmTask, { model: SettingField; effort: SettingField | null }>;

/**
 * Reasoning-effort value each preset app understands. Codex tops out at "xhigh" (its levels are minimal, low, medium,
 * high, xhigh), so our "max" maps there; Claude Code takes "max" as is.
 */
const PRESET_EFFORT = {
  claude: { flag: (effort: Exclude<LlmEffort, "auto">) => `--effort ${effort}` },
  codex: {
    flag: (effort: Exclude<LlmEffort, "auto">) => `-c model_reasoning_effort=${effort === "max" ? "xhigh" : effort}`,
  },
} as const satisfies Record<AiCommandPreset, { flag: (effort: Exclude<LlmEffort, "auto">) => string }>;

const PRESET_MODEL_FLAG = { claude: "--model", codex: "-m" } as const satisfies Record<AiCommandPreset, string>;

/**
 * The preset's command plus the task's model and effort options. Model names are already restricted to
 * MODEL_NAME_PATTERN, so nothing here can carry shell syntax: on POSIX the single quotes are belt and braces, and on
 * Windows (cmd.exe, where single quotes are literal characters) the pattern alone keeps the argument inert.
 */
function presetCommand(preset: AiCommandPreset, model: string, effort: LlmEffort): string {
  const parts: string[] = [AI_COMMAND_PRESETS[preset].command];
  if (model) parts.push(`${PRESET_MODEL_FLAG[preset]} ${process.platform === "win32" ? model : `'${model}'`}`);
  if (effort !== "auto") parts.push(PRESET_EFFORT[preset].flag(effort));
  return parts.join(" ");
}

/**
 * What `llm.ts` needs, resolved at call time. Without a task this is the default configuration (what the Settings
 * "Test" button checks). A custom LLM_COMMAND is opaque, so model overrides and effort never reach it.
 */
export function getLlm(task?: LlmTask): LlmConfig {
  const { values } = getSettings();
  const fields = task ? TASK_FIELDS[task] : null;
  const override = fields ? values[fields.model] : "";
  const effort = fields?.effort ? values[fields.effort] : "auto";
  let command = "";
  if (values.aiMode === "command") {
    command =
      envText("LLM_COMMAND") ||
      (values.llmCommandPreset ? presetCommand(values.llmCommandPreset, override, effort) : "");
  }
  return {
    mode: values.aiMode,
    command,
    provider: values.aiMode === "anthropic" ? "anthropic" : "openai",
    baseUrl: values.llmBaseUrl,
    apiKey: values.llmApiKey,
    model: override || values.llmModel,
    effort,
  };
}

export function llmConfigured(): boolean {
  return getSettings().values.aiMode !== "off";
}

export type AdvancedFeature = "events" | "qualityChecks" | "speakers" | "storyPlan" | "review";

const ADVANCED_FIELDS = {
  events: "advEvents",
  qualityChecks: "advQualityChecks",
  speakers: "advSpeakers",
  storyPlan: "advStoryPlan",
  review: "advReview",
} as const satisfies Record<AdvancedFeature, SettingField>;

/**
 * The only reader of the Advanced fields: true when Advanced mode is on (or `force`d for one run by `--advanced`) and
 * the feature's own checkbox is on. Features fed to the AI also need an AI mode other than "off".
 */
export function advancedOn(feature: AdvancedFeature, force = false): boolean {
  const { values } = getSettings();
  if (!(values.advancedMode || force)) return false;
  if (feature === "speakers") {
    return values.advSpeakers === "local" || (values.advSpeakers === "elevenlabs" && values.elevenLabsApiKey !== "");
  }
  if (!values[ADVANCED_FIELDS[feature]]) return false;
  // Features that only feed or call the AI need an AI mode.
  return feature === "qualityChecks" || values.aiMode !== "off";
}

/** Which diarizer the speakers feature uses; "off" whenever `advancedOn("speakers", force)` is false. */
export function advancedSpeakers(force = false): SpeakerEngine {
  return advancedOn("speakers", force) ? getSettings().values.advSpeakers : "off";
}

/** The rules text (`advRules`) for the planner and critic prompts; "" without Advanced mode. */
export function advancedRules(force = false): string {
  const { values } = getSettings();
  return values.advancedMode || force ? values.advRules : "";
}

/** ElevenLabs key for the hosted speakers engine; "" when unset. */
export function elevenLabsKey(): string {
  return getSettings().values.elevenLabsApiKey;
}

/** The planner's guidance: the saved text, or the built-in default. */
export function planGuidance(): string {
  return getSettings().values.planPrompt || DEFAULT_PLAN_GUIDANCE;
}

/** Loudness target of the quality checks, in LUFS. A value, not a gate: callers check `advancedOn("qualityChecks")` first. */
export function advancedLoudnessTarget(): number {
  return getSettings().values.advLoudnessTarget;
}

/** Rules that span fields, checked on the merged result of a change. */
function checkCombination(values: SettingValues, hasEnvCommand: boolean): void {
  if (values.aiMode === "command" && !hasEnvCommand && values.llmCommandPreset === null) {
    throw new ValidationError("Choose which AI app to use (llmCommandPreset)");
  }
  if ((values.aiMode === "openai" || values.aiMode === "anthropic") && values.llmModel === "") {
    throw new ValidationError("Enter a model name (llmModel) to use an API");
  }
}

/**
 * Applies a partial change and persists it. All-or-nothing: throws ValidationError (400) for a bad field or
 * unknown key and ConflictError (409) for a field an environment variable decides; nothing is written then.
 * `llmApiKey: ""`, `llmModel: ""`, `llmBaseUrl: ""`, `highlightPrompt: ""`, `socialPrompt: ""` and the three task model
 * overrides clear the saved value (the prompts then fall back to their built-in guidance, a task to the default model).
 */
export async function updateSettings(patch: Record<string, unknown>): Promise<void> {
  const changes: StoredSettings = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!(SETTING_FIELDS as readonly string[]).includes(key)) {
      throw new ValidationError(`Unknown setting "${key}" (allowed: ${SETTING_FIELDS.join(", ")})`);
    }
    const field = key as SettingField;
    changes[field] = parseField(field, value);
  }
  for (const field of Object.keys(changes) as SettingField[]) {
    const envVar = lockingEnv(field);
    if (envVar)
      throw new ConflictError(
        `"${field}" is set by ${envVar} in your environment or .env file. Remove it there to change it here.`,
      );
  }
  if (typeof changes.whisperModel === "string" && !(await whisperModelInstalled(changes.whisperModel))) {
    throw new ValidationError(`Download the "${changes.whisperModel}" model first, then select it`);
  }

  const stored = { ...readStored(), ...changes };
  for (const field of SETTING_FIELDS) {
    if (stored[field] === "" || (field === "llmCommandPreset" && stored[field] === null)) delete stored[field];
  }
  checkCombination(resolve(stored).values, Boolean(envText("LLM_COMMAND")));

  const file = settingsPath();
  await mkdir(WORKSPACE_DIR, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    // 0600: the file can hold an API key. The mode is applied again after the write because umask only ever removes bits.
    await writeFile(temp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") await chmod(temp, 0o600);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export interface PublicSettings {
  values: Omit<SettingValues, "llmApiKey" | "elevenLabsApiKey">;
  /** The API keys are never returned. */
  llmApiKeySet: boolean;
  elevenLabsApiKeySet: boolean;
  sources: Record<SettingField, SettingSource>;
  envVars: Partial<Record<SettingField, string>>;
  /** Built-in guidance texts: what an empty prompt value stands for. */
  defaults: { highlightPrompt: string; socialPrompt: string; planPrompt: string };
  aiCommandPresets: { id: AiCommandPreset; label: string; command: string; found: boolean }[];
}

export function publicSettings(): PublicSettings {
  const { values, sources, envVars } = getSettings();
  const { llmApiKey, elevenLabsApiKey, ...rest } = values;
  return {
    values: rest,
    llmApiKeySet: llmApiKey !== "",
    elevenLabsApiKeySet: elevenLabsApiKey !== "",
    sources,
    envVars,
    defaults: {
      highlightPrompt: DEFAULT_HIGHLIGHT_GUIDANCE,
      socialPrompt: DEFAULT_SOCIAL_GUIDANCE,
      planPrompt: DEFAULT_PLAN_GUIDANCE,
    },
    aiCommandPresets: (Object.keys(AI_COMMAND_PRESETS) as AiCommandPreset[]).map((id) => ({
      id,
      label: AI_COMMAND_PRESETS[id].label,
      command: AI_COMMAND_PRESETS[id].command,
      found: Bun.which(AI_COMMAND_PRESETS[id].binary) !== null,
    })),
  };
}
