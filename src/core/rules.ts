/**
 * Rules (Advanced mode, phase 5): a complaint either maps to a registered QA check, which is turned on or made
 * stricter, or becomes one line of guidance (`advRules`) for the planner and critics.
 *
 * The registry names the qa.ts constants it overrides, so `qaRules()` is the single place that reads
 * `<workspace>/rules.json`. Matching uses the AI when one is configured and falls back to keywords.
 */
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { MAX_PROMPT_CHARS } from "../shared/settings";
import type { QaCheck } from "../shared/types";
import { WORKSPACE_DIR } from "./config";
import { chatJson, type ChatMessage } from "./llm";
import { getSettings, llmConfigured, updateSettings, type LlmTask } from "./settings";
import { ValidationError } from "./store";

/** Ids of the checks the registry can tune (the QaCheck union, captionSync included). */
export type RuleCheckId = QaCheck;

export type RuleResult =
  | { kind: "check"; check: RuleCheckId; change: "enabled" | "tightened"; detail: string }
  | { kind: "note"; line: string };

/**
 * One tunable threshold. `id` is the exact constant name in src/core/qa.ts, so a saved override is applied by
 * replacing that constant's value. `step` is signed: the direction that makes the check stricter.
 */
export interface RuleThreshold {
  id: string;
  label: string;
  /** Unit shown in details and prompts, e.g. "LU" or "dBTP"; "" when the value is a ratio. */
  unit: string;
  defaultValue: number;
  step: number;
  /** Tightest allowed value; tightening stops here. */
  bound: number;
}

export interface RuleCheck {
  id: RuleCheckId;
  description: string;
  /** Lower-case words and phrases a complaint can contain. */
  keywords: string[];
  enabledByDefault: boolean;
  thresholds: RuleThreshold[];
}

/**
 * Checks and their thresholds. The defaults mirror src/core/qa.ts; when qa.ts changes a constant, this registry
 * must change with it.
 */
export const RULE_CHECKS: RuleCheck[] = [
  {
    id: "flash",
    description: "a one-frame flash or strobe in the picture",
    keywords: ["flash", "flashes", "flashing", "strobe", "strobing", "flicker", "white frame", "bright frame"],
    enabledByDefault: true,
    thresholds: [
      {
        id: "FLASH_MIN_DIFF",
        label: "minimum flash difference",
        unit: "",
        defaultValue: 15,
        step: -3,
        bound: 6,
      },
      {
        id: "FLASH_PAIR_RATIO",
        label: "flash pair ratio",
        unit: "",
        defaultValue: 0.6,
        step: 0.1,
        bound: 0.9,
      },
    ],
  },
  {
    id: "black",
    description: "an unintended black or very dark run",
    keywords: ["black", "blackout", "black frame", "black screen", "dark gap", "goes dark"],
    enabledByDefault: true,
    thresholds: [
      {
        id: "BLACK_MIN_SECONDS",
        label: "shortest black run",
        unit: "s",
        defaultValue: 0.03,
        step: -0.01,
        bound: 0.01,
      },
    ],
  },
  {
    id: "frozen",
    description: "the picture freezes or sticks",
    keywords: ["freeze", "freezes", "frozen", "stuck frame", "still frame", "paused picture", "picture stops"],
    enabledByDefault: true,
    thresholds: [
      {
        id: "FREEZE_MIN_SECONDS",
        label: "shortest frozen run",
        unit: "s",
        defaultValue: 0.2,
        step: -0.1,
        bound: 0.05,
      },
    ],
  },
  {
    id: "loudness",
    description: "the mix is too loud, too quiet or uneven",
    keywords: ["loud", "louder", "quiet", "quieter", "volume", "audio level", "loudness", "too low", "too high"],
    enabledByDefault: true,
    thresholds: [
      {
        id: "LOUDNESS_TOLERANCE",
        label: "loudness tolerance",
        unit: "LU",
        defaultValue: 2,
        step: -0.5,
        bound: 0.5,
      },
    ],
  },
  {
    id: "truePeak",
    description: "the sound clips or distorts at the peak",
    keywords: ["clip", "clips", "clipping", "distort", "distorted", "crackle", "true peak", "blown out", "static"],
    enabledByDefault: true,
    thresholds: [
      {
        id: "TRUE_PEAK_LIMIT",
        label: "true peak limit",
        unit: "dBTP",
        defaultValue: -1,
        step: -0.5,
        bound: -3,
      },
    ],
  },
  {
    id: "soundOverVoice",
    description: "a sound effect or music drowns the voice",
    keywords: [
      "drown",
      "drowns",
      "drowned",
      "music too loud",
      "music louder",
      "sound effect too loud",
      "sfx too loud",
      "can't hear",
      "cant hear",
      "voice buried",
      "voice is too quiet",
      "speech is too quiet",
      "over the voice",
    ],
    enabledByDefault: true,
    thresholds: [
      {
        id: "SOUND_OVER_VOICE_LU",
        label: "sound over voice allowance",
        unit: "LU",
        defaultValue: 6,
        step: -1.5,
        bound: 0,
      },
    ],
  },
  {
    id: "captionSync",
    description: "captions or subtitles do not land on the spoken word",
    keywords: [
      "caption",
      "captions",
      "subtitle",
      "subtitles",
      "out of sync",
      "unsynced",
      "caption timing",
      "subtitle timing",
      "captions land",
      "land late",
      "land early",
      "text is late",
      "text is early",
    ],
    enabledByDefault: false,
    thresholds: [
      {
        id: "CAPTION_ONSET_TOLERANCE",
        label: "caption onset tolerance",
        unit: "s",
        defaultValue: 0.25,
        step: -0.05,
        bound: 0.1,
      },
    ],
  },
];

export const rulesPath = () => join(WORKSPACE_DIR, "rules.json");

interface RulesFile {
  /** Check ids that are off; the registry's default-off checks start here. */
  disabled: string[];
  /** Overrides by qa.ts constant name. */
  thresholds: Record<string, number>;
}

export interface QaRules {
  disabled: string[];
  thresholds: Record<string, number>;
}

const CHECK_IDS = new Set<string>(RULE_CHECKS.map((check) => check.id));
const THRESHOLD_IDS = new Set<string>(RULE_CHECKS.flatMap((check) => check.thresholds.map((t) => t.id)));
const DEFAULT_DISABLED = RULE_CHECKS.filter((check) => !check.enabledByDefault).map((check) => check.id);
const EPSILON = 1e-9;

/** The registry entry for an id, or undefined for an unknown id. */
export function ruleCheck(id: string): RuleCheck | undefined {
  return RULE_CHECKS.find((check) => check.id === id);
}

function readRules(): RulesFile {
  let raw: string;
  try {
    raw = readFileSync(rulesPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { disabled: [...DEFAULT_DISABLED], thresholds: {} };
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${rulesPath()} is not valid JSON. Fix it or delete the file to reset your rules.`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`${rulesPath()} must contain a JSON object. Fix it or delete the file to reset your rules.`);
  }
  const record = data as Record<string, unknown>;
  const disabled = Array.isArray(record.disabled)
    ? record.disabled.filter((id): id is string => typeof id === "string" && CHECK_IDS.has(id))
    : [...DEFAULT_DISABLED];
  const thresholds: Record<string, number> = {};
  if (typeof record.thresholds === "object" && record.thresholds !== null && !Array.isArray(record.thresholds)) {
    for (const [id, value] of Object.entries(record.thresholds)) {
      if (THRESHOLD_IDS.has(id) && typeof value === "number" && Number.isFinite(value)) thresholds[id] = value;
    }
  }
  return { disabled: [...new Set(disabled)], thresholds };
}

/**
 * Disabled checks and threshold overrides for the quality checks. Reads `<workspace>/rules.json`; without the file,
 * every default-on check runs and the caption-timing check is off.
 */
export function qaRules(): QaRules {
  const { disabled, thresholds } = readRules();
  return { disabled: [...disabled], thresholds: { ...thresholds } };
}

async function writeRules(rules: RulesFile): Promise<void> {
  await mkdir(WORKSPACE_DIR, { recursive: true });
  const file = rulesPath();
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(rules, null, 2)}\n`);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

function cleanComplaint(input: unknown): string {
  if (typeof input !== "string") throw new ValidationError("complaint must be a string");
  const line = input.replace(/\s+/g, " ").trim();
  if (line === "") throw new ValidationError("complaint must not be empty");
  return line;
}

function mentions(text: string, keyword: string): boolean {
  const word = keyword.toLowerCase();
  if (word.includes(" ")) return text.includes(word);
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:s|es|ed|ing)?(?:[^a-z0-9]|$)`).test(text);
}

/** The check with the strongest keyword hit, or null. Longest matched keyword wins; registry order breaks ties. */
export function keywordCheck(complaint: string): RuleCheckId | null {
  const text = complaint.toLowerCase();
  let best: RuleCheckId | null = null;
  let bestScore = 0;
  for (const check of RULE_CHECKS) {
    let score = 0;
    for (const keyword of check.keywords) {
      if (mentions(text, keyword)) score += keyword.length;
    }
    if (score > bestScore) {
      best = check.id;
      bestScore = score;
    }
  }
  return best;
}

interface AiAnswer {
  check: RuleCheckId | null;
  reason: string;
}

/** Strictly accepts only `{check: known id | null, reason: string}`; anything else is a failed answer. */
function parseAiAnswer(answer: unknown): AiAnswer | null {
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return null;
  const record = answer as Record<string, unknown>;
  if (typeof record.reason !== "string") return null;
  const check = record.check;
  if (check === null) return { check: null, reason: record.reason };
  if (typeof check !== "string" || !CHECK_IDS.has(check)) return null;
  return { check: check as RuleCheckId, reason: record.reason };
}

function checkPrompt(rules: RulesFile): string {
  const lines = RULE_CHECKS.map((check) => {
    const state = rules.disabled.includes(check.id) ? "off" : "on";
    const thresholds = check.thresholds
      .map((t) => `${t.id}=${rules.thresholds[t.id] ?? t.defaultValue}${t.unit}`)
      .join(", ");
    return `- ${check.id} (${state}): ${check.description}. Thresholds: ${thresholds}. Keywords: ${check.keywords.join(", ")}.`;
  });
  return [
    "You map a viewer's complaint about a gaming clip to one of the quality checks below.",
    'Answer with JSON only: {"check": "<id>" | null, "reason": "<short explanation>"}.',
    "Pick a check only when it clearly addresses the complaint; otherwise null.",
    "",
    ...lines,
  ].join("\n");
}

/** The AI's check; null for a valid "no check fits", undefined when the call or its answer failed. */
async function aiCheck(
  deps: RuleDeps,
  complaint: string,
  rules: RulesFile,
  signal?: AbortSignal,
): Promise<RuleCheckId | null | undefined> {
  const messages: ChatMessage[] = [
    { role: "system", content: checkPrompt(rules) },
    { role: "user", content: complaint },
  ];
  let answer: unknown;
  try {
    answer = await deps.chatJson("review", messages, signal);
  } catch {
    return undefined;
  }
  return parseAiAnswer(answer)?.check;
}

function tighten(check: RuleCheck, rules: RulesFile): { threshold: RuleThreshold; from: number; to: number } | null {
  for (const threshold of check.thresholds) {
    const from = rules.thresholds[threshold.id] ?? threshold.defaultValue;
    const atBound = threshold.step < 0 ? from <= threshold.bound + EPSILON : from >= threshold.bound - EPSILON;
    if (atBound) continue;
    const stepped = from + threshold.step;
    const next = threshold.step < 0 ? Math.max(threshold.bound, stepped) : Math.min(threshold.bound, stepped);
    return { threshold, from, to: Math.round(next * 1000) / 1000 };
  }
  return null;
}

/** Appends `- complaint` to the guidance text; fails when the text is already at its limit. */
async function addNote(complaint: string): Promise<RuleResult> {
  const line = `- ${complaint}`;
  const current = getSettings().values.advRules;
  const next = current === "" ? line : `${current}\n${line}`;
  if (next.length > MAX_PROMPT_CHARS) {
    throw new ValidationError(
      `The rules text is full (${MAX_PROMPT_CHARS} characters). Shorten it in Settings, then add this rule.`,
    );
  }
  await updateSettings({ advRules: next });
  return { kind: "note", line };
}

export interface RuleDeps {
  llmConfigured: () => boolean;
  chatJson: (task: LlmTask, messages: ChatMessage[], signal?: AbortSignal) => Promise<unknown>;
}

const DEFAULT_DEPS: RuleDeps = {
  llmConfigured: () => llmConfigured(),
  chatJson: (task, messages, signal) => chatJson(task, messages, signal),
};

/**
 * Adds a rule. A matching check is enabled (when off) or tightened one step (until its bound); at the bound, or
 * without a match, the complaint becomes one guidance line. `deps` lets tests stub the AI.
 */
export async function addRuleWith(deps: RuleDeps, complaintInput: string, signal?: AbortSignal): Promise<RuleResult> {
  const complaint = cleanComplaint(complaintInput);
  const rules = readRules();
  const aiMatched = deps.llmConfigured() ? await aiCheck(deps, complaint, rules, signal) : undefined;
  const matched = aiMatched === undefined ? keywordCheck(complaint) : aiMatched;
  if (!matched) return addNote(complaint);

  const check = ruleCheck(matched);
  if (!check) return addNote(complaint);

  if (rules.disabled.includes(check.id)) {
    rules.disabled = rules.disabled.filter((id) => id !== check.id);
    await writeRules(rules);
    return { kind: "check", check: check.id, change: "enabled", detail: `Turned on the ${check.id} check.` };
  }

  const step = tighten(check, rules);
  if (!step) return addNote(complaint);
  rules.thresholds = { ...rules.thresholds, [step.threshold.id]: step.to };
  await writeRules(rules);
  const unit = step.threshold.unit === "" ? "" : ` ${step.threshold.unit}`;
  return {
    kind: "check",
    check: check.id,
    change: "tightened",
    detail: `Tightened ${step.threshold.id} from ${step.from}${unit} to ${step.to}${unit} (${step.threshold.label}).`,
  };
}

/**
 * `clip rule add "<complaint>"`: a registered QA check is turned on or tightened; otherwise the complaint becomes
 * a line of guidance. Rules belong to Advanced mode and refuse to run while it is off.
 */
export async function addRule(complaint: string, signal?: AbortSignal): Promise<RuleResult> {
  if (!getSettings().values.advancedMode) {
    throw new ValidationError("Rules need Advanced mode. Turn it on in Settings first.");
  }
  return addRuleWith(DEFAULT_DEPS, complaint, signal);
}
