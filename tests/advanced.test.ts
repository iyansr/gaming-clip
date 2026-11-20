import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import {
  advancedOn,
  advancedRules,
  advancedSpeakers,
  publicSettings,
  settingsPath,
  updateSettings,
} from "../src/core/settings";

// tests/setup.ts points the workspace at a temporary directory, so settings.json here is the test's own.
afterEach(async () => {
  await rm(settingsPath(), { force: true });
});

describe("advancedOn", () => {
  test("a feature runs only with the master switch (or --advanced) and its own checkbox", async () => {
    expect(advancedOn("qualityChecks")).toBe(false);
    expect(advancedOn("qualityChecks", true)).toBe(false);

    await updateSettings({ advQualityChecks: true });
    expect(advancedOn("qualityChecks")).toBe(false);
    expect(advancedOn("qualityChecks", true)).toBe(true);

    await updateSettings({ advancedMode: true });
    expect(advancedOn("qualityChecks")).toBe(true);

    await updateSettings({ advQualityChecks: false });
    expect(advancedOn("qualityChecks")).toBe(false);
    expect(advancedOn("qualityChecks", true)).toBe(false);
  });

  test("events feed the AI, so they stay off while the AI mode is off", async () => {
    await updateSettings({ advancedMode: true, advEvents: true });
    expect(advancedOn("events")).toBe(false);
    await updateSettings({ aiMode: "command", llmCommandPreset: "claude" });
    expect(advancedOn("events")).toBe(true);
  });
});

describe("phase 2-5 gates", () => {
  test("speakers: local needs only the switch, ElevenLabs also needs its key", async () => {
    await updateSettings({ advancedMode: true });
    expect(advancedOn("speakers")).toBe(false);
    await updateSettings({ advancedMode: false, advSpeakers: "local" });
    expect(advancedSpeakers()).toBe("off");
    expect(advancedSpeakers(true)).toBe("local");
    await updateSettings({ advancedMode: true, advSpeakers: "elevenlabs" });
    expect(advancedSpeakers()).toBe("off");
    await updateSettings({ elevenLabsApiKey: "el-test-key" });
    expect(advancedSpeakers()).toBe("elevenlabs");
    expect(publicSettings().elevenLabsApiKeySet).toBe(true);
    expect(JSON.stringify(publicSettings())).not.toContain("el-test-key");
  });

  test("story plan and review need the AI; rules reach prompts only with Advanced on", async () => {
    await updateSettings({ advStoryPlan: true, advReview: true, advRules: "never cut a laugh" });
    expect(advancedRules()).toBe("");
    expect(advancedRules(true)).toBe("never cut a laugh");
    await updateSettings({ advancedMode: true });
    expect([advancedOn("storyPlan"), advancedOn("review")]).toEqual([false, false]);
    await updateSettings({ aiMode: "command", llmCommandPreset: "claude" });
    expect([advancedOn("storyPlan"), advancedOn("review")]).toEqual([true, true]);
  });
});
