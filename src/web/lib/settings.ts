import type { AiCommandPreset, AiMode, PublicSettings, SettingValues } from "../../core/settings";
import type { LlmEffort, SpeakerEngine } from "../../shared/settings";

export type { AiCommandPreset, AiMode };

export interface SettingsInfo {
  port: number;
  host: string;
  workspace: string;
  models: string;
  version: string;
}

export type SettingsResponse = PublicSettings & { info: SettingsInfo };
export type SettingsPatch = Partial<SettingValues>;

/** What the dialog edits. `apiKey` is only what the user typed: the saved key never reaches the browser. */
export interface Draft {
  aiMode: AiMode;
  llmCommandPreset: AiCommandPreset | null;
  llmModel: string;
  /** Per-task model names; empty means "use the default model above". */
  highlightModel: string;
  autoeditModel: string;
  socialModel: string;
  highlightEffort: LlmEffort;
  autoeditEffort: LlmEffort;
  planModel: string;
  reviewModel: string;
  planEffort: LlmEffort;
  reviewEffort: LlmEffort;
  llmBaseUrl: string;
  apiKey: string;
  clearApiKey: boolean;
  whisperModel: string;
  defaultLanguage: string;
  renderJobs: number;
  /** The guidance text as shown in the editor: the saved prompt, or the built-in default when none is saved. */
  highlightPrompt: string;
  socialPrompt: string;
  /** The story planner's guidance as shown in the editor (saved text, or the built-in default). */
  planPrompt: string;
  advancedMode: boolean;
  advEvents: boolean;
  advQualityChecks: boolean;
  /** Loudness the quality checks expect, in LUFS. */
  advLoudnessTarget: number;
  advSpeakers: SpeakerEngine;
  advStoryPlan: boolean;
  advReview: boolean;
  /** Notes the planner and critics always read. */
  advRules: string;
  /** Only what the user typed: the saved ElevenLabs key never reaches the browser. */
  elevenLabsApiKey: string;
  clearElevenLabsApiKey: boolean;
}

export function draftFrom(settings: SettingsResponse): Draft {
  const { values } = settings;
  return {
    aiMode: values.aiMode,
    llmCommandPreset: values.llmCommandPreset,
    llmModel: values.llmModel,
    highlightModel: values.highlightModel,
    autoeditModel: values.autoeditModel,
    socialModel: values.socialModel,
    highlightEffort: values.highlightEffort,
    autoeditEffort: values.autoeditEffort,
    planModel: values.planModel,
    reviewModel: values.reviewModel,
    planEffort: values.planEffort,
    reviewEffort: values.reviewEffort,
    llmBaseUrl: values.llmBaseUrl,
    apiKey: "",
    clearApiKey: false,
    whisperModel: values.whisperModel,
    defaultLanguage: values.defaultLanguage,
    renderJobs: values.renderJobs,
    highlightPrompt: values.highlightPrompt || settings.defaults.highlightPrompt,
    socialPrompt: values.socialPrompt || settings.defaults.socialPrompt,
    planPrompt: values.planPrompt || settings.defaults.planPrompt,
    advancedMode: values.advancedMode,
    advEvents: values.advEvents,
    advQualityChecks: values.advQualityChecks,
    advLoudnessTarget: values.advLoudnessTarget,
    advSpeakers: values.advSpeakers,
    advStoryPlan: values.advStoryPlan,
    advReview: values.advReview,
    advRules: values.advRules,
    elevenLabsApiKey: "",
    clearElevenLabsApiKey: false,
  };
}

/** Only the fields that changed and that no environment variable decides. */
export function buildPatch(draft: Draft, settings: SettingsResponse): SettingsPatch {
  const { values, sources } = settings;
  const patch: SettingsPatch = {};
  const free = (field: keyof SettingValues) => sources[field] !== "env";
  if (free("aiMode") && draft.aiMode !== values.aiMode) patch.aiMode = draft.aiMode;
  if (free("llmCommandPreset") && draft.llmCommandPreset !== values.llmCommandPreset)
    patch.llmCommandPreset = draft.llmCommandPreset;
  if (free("llmModel") && draft.llmModel.trim() !== values.llmModel) patch.llmModel = draft.llmModel;
  for (const field of ["highlightModel", "autoeditModel", "socialModel", "planModel", "reviewModel"] as const) {
    if (free(field) && draft[field].trim() !== values[field]) patch[field] = draft[field].trim();
  }
  for (const field of ["highlightEffort", "autoeditEffort", "planEffort", "reviewEffort"] as const) {
    if (free(field) && draft[field] !== values[field]) patch[field] = draft[field];
  }
  if (free("llmBaseUrl") && draft.llmBaseUrl.trim().replace(/\/+$/, "") !== values.llmBaseUrl)
    patch.llmBaseUrl = draft.llmBaseUrl;
  if (free("llmApiKey")) {
    if (draft.apiKey !== "") patch.llmApiKey = draft.apiKey;
    else if (draft.clearApiKey) patch.llmApiKey = "";
  }
  if (free("whisperModel") && draft.whisperModel !== values.whisperModel) patch.whisperModel = draft.whisperModel;
  if (free("defaultLanguage") && draft.defaultLanguage !== values.defaultLanguage)
    patch.defaultLanguage = draft.defaultLanguage;
  if (free("renderJobs") && draft.renderJobs !== values.renderJobs) patch.renderJobs = draft.renderJobs;
  for (const field of ["advancedMode", "advEvents", "advQualityChecks", "advStoryPlan", "advReview"] as const) {
    if (free(field) && draft[field] !== values[field]) patch[field] = draft[field];
  }
  if (free("advLoudnessTarget") && draft.advLoudnessTarget !== values.advLoudnessTarget)
    patch.advLoudnessTarget = draft.advLoudnessTarget;
  if (free("advSpeakers") && draft.advSpeakers !== values.advSpeakers) patch.advSpeakers = draft.advSpeakers;
  if (free("advRules") && draft.advRules.trim() !== values.advRules.trim()) patch.advRules = draft.advRules;
  if (free("elevenLabsApiKey")) {
    if (draft.elevenLabsApiKey !== "") patch.elevenLabsApiKey = draft.elevenLabsApiKey;
    else if (draft.clearElevenLabsApiKey) patch.elevenLabsApiKey = "";
  }
  for (const field of ["highlightPrompt", "socialPrompt", "planPrompt"] as const) {
    const fallback = settings.defaults[field];
    if (draft[field].trim() === (values[field] || fallback).trim()) continue;
    // Text equal to the built-in default is saved as "" so a later improvement of the default reaches the user.
    patch[field] = draft[field].trim() === fallback.trim() ? "" : draft[field];
  }
  return patch;
}

export function fmtBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}
