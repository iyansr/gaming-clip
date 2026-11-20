import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { advancedOn, settingsPath, updateSettings } from "../src/core/settings";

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
