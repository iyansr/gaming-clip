import { afterEach, describe, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";

import type { ChatMessage } from "../src/core/llm";
import {
  addRule,
  addRuleWith,
  keywordCheck,
  qaRules,
  rulesPath,
  type RuleCheckId,
  type RuleDeps,
} from "../src/core/rules";
import { getSettings, settingsPath, updateSettings } from "../src/core/settings";
import { MAX_PROMPT_CHARS } from "../src/shared/settings";

// tests/setup.ts points the workspace at a temporary directory, so rules.json and settings.json are the test's own.
afterEach(async () => {
  await rm(rulesPath(), { force: true });
  await rm(settingsPath(), { force: true });
});

const noAi: RuleDeps = {
  llmConfigured: () => false,
  chatJson: async () => {
    throw new Error("the AI is off in this test");
  },
};

const failingAi: RuleDeps = {
  llmConfigured: () => true,
  chatJson: async () => {
    throw new Error("offline");
  },
};

interface Call {
  task: string;
  messages: ChatMessage[];
}

function stubAi(answer: unknown, calls: Call[] = []): RuleDeps {
  return {
    llmConfigured: () => true,
    chatJson: async (task, messages) => {
      calls.push({ task, messages });
      return answer;
    },
  };
}

const saved = async (): Promise<{ disabled: string[]; thresholds: Record<string, number> }> =>
  JSON.parse(await readFile(rulesPath(), "utf8"));

describe("qaRules", () => {
  test("without rules.json every default-on check runs and captionSync is off", () => {
    expect(qaRules()).toEqual({ disabled: ["captionSync"], thresholds: {} });
  });

  test("reads disabled checks and threshold overrides from rules.json", async () => {
    await Bun.write(
      rulesPath(),
      JSON.stringify({ disabled: ["flash", "unknown"], thresholds: { LOUDNESS_TOLERANCE: 1.5, nope: 3 } }),
    );
    expect(qaRules()).toEqual({ disabled: ["flash"], thresholds: { LOUDNESS_TOLERANCE: 1.5 } });
  });
});

describe("keyword mapping", () => {
  test("complaints map to their check", () => {
    const cases: [string, RuleCheckId | null][] = [
      ["white flashes everywhere", "flash"],
      ["there is a black frame", "black"],
      ["the picture freezes", "frozen"],
      ["the audio is too quiet", "loudness"],
      ["the sound is clipping", "truePeak"],
      ["music too loud over the voice", "soundOverVoice"],
      ["captions land late", "captionSync"],
      ["make it funnier", null],
    ];
    for (const [complaint, expected] of cases) expect(keywordCheck(complaint)).toBe(expected);
  });

  test("a matching complaint enables an off check and persists it", async () => {
    const result = await addRuleWith(noAi, "captions land late");
    expect(result).toMatchObject({ kind: "check", check: "captionSync", change: "enabled" });
    expect(qaRules().disabled).toEqual([]);
    expect((await saved()).disabled).toEqual([]);
  });
});

describe("tightening", () => {
  test("steps down to the bound, then appends a note", async () => {
    for (const tolerance of [1.5, 1, 0.5]) {
      const result = await addRuleWith(noAi, "too loud");
      expect(result).toMatchObject({ kind: "check", check: "loudness", change: "tightened" });
      expect(qaRules().thresholds).toEqual({ LOUDNESS_TOLERANCE: tolerance });
    }
    const result = await addRuleWith(noAi, "too loud");
    expect(result).toEqual({ kind: "note", line: "- too loud" });
    expect(qaRules().thresholds).toEqual({ LOUDNESS_TOLERANCE: 0.5 });
    expect(getSettings().values.advRules).toBe("- too loud");
  });

  test("rules.json holds the override after a write", async () => {
    await addRuleWith(noAi, "too loud");
    expect(await saved()).toEqual({ disabled: ["captionSync"], thresholds: { LOUDNESS_TOLERANCE: 1.5 } });
  });
});

describe("notes", () => {
  test("an unmatched complaint becomes one guidance line", async () => {
    await updateSettings({ advRules: "never cut a laugh" });
    const result = await addRuleWith(noAi, "make the intro funnier");
    expect(result).toEqual({ kind: "note", line: "- make the intro funnier" });
    expect(getSettings().values.advRules).toBe("never cut a laugh\n- make the intro funnier");
  });

  test("fails clearly when the guidance text is full", async () => {
    await updateSettings({ advRules: "x".repeat(MAX_PROMPT_CHARS - 5) });
    const error = await addRuleWith(noAi, "make it funnier").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("full");
  });
});

describe("AI matching", () => {
  test("uses one review call and accepts a known check", async () => {
    const calls: Call[] = [];
    const result = await addRuleWith(stubAi({ check: "flash", reason: "bright frame" }, calls), "something is wrong");
    expect(result).toMatchObject({ kind: "check", check: "flash", change: "tightened" });
    expect(qaRules().thresholds).toEqual({ FLASH_MIN_DIFF: 12 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.task).toBe("review");
    const system = calls[0]!.messages[0]!.content;
    expect(typeof system).toBe("string");
    expect(system as string).toContain("captionSync");
  });

  test("a valid null answer becomes a note, without keyword fallback", async () => {
    const result = await addRuleWith(stubAi({ check: null, reason: "no check fits" }), "too loud");
    expect(result).toEqual({ kind: "note", line: "- too loud" });
    expect(qaRules().thresholds).toEqual({});
  });

  test("an invalid answer falls back to keywords", async () => {
    const result = await addRuleWith(stubAi({ check: "nonsense", reason: "?" }), "the picture freezes");
    expect(result).toMatchObject({ kind: "check", check: "frozen", change: "tightened" });
    expect(qaRules().thresholds).toEqual({ FREEZE_MIN_SECONDS: 0.1 });
  });

  test("a failed call falls back to keywords", async () => {
    const result = await addRuleWith(failingAi, "music drowns the voice");
    expect(result).toMatchObject({ kind: "check", check: "soundOverVoice", change: "tightened" });
    expect(qaRules().thresholds).toEqual({ SOUND_OVER_VOICE_LU: 4.5 });
  });
});

describe("addRule", () => {
  test("refuses while Advanced mode is off", async () => {
    const error = await addRule("too loud").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Advanced mode");
    expect(qaRules().thresholds).toEqual({});
  });

  test("runs keyword matching with Advanced mode on and the AI off", async () => {
    await updateSettings({ advancedMode: true });
    const result = await addRule("too loud");
    expect(result).toMatchObject({ kind: "check", check: "loudness", change: "tightened" });
  });
});
