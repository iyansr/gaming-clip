import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCanvas, loadImage } from "@napi-rs/canvas";

import { BIN } from "../src/core/config";
import { labelTiles, makeContactSheets, sampleTimes } from "../src/core/contactsheet";
import { run } from "../src/core/exec";
import {
  captionLines,
  contradictsCaptions,
  formatCaptionLines,
  formatMetrics,
  formatSpoken,
  MAX_REVIEW_ROUNDS,
  parseCriticAnswer,
  parseJudgeAnswer,
  reviewClip,
  type ReviewArtefacts,
  type ReviewDeps,
  ReviewFormatError,
  runReview,
  saveReview,
  spokenWords,
} from "../src/core/review";
import { createProject, getProject, updateProject, ValidationError } from "../src/core/store";
import { buildTimeMap } from "../src/shared/timemap";
import { EMPTY_TIMELINE } from "../src/shared/types";
import type { Clip, ClipQa, ClipReview, Project, ReviewFault } from "../src/shared/types";

// ---------------------------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------------------------

const CLIP_ID = "clip01";

function makeProject(over: Partial<Clip> = {}): Project {
  const clip = {
    id: CLIP_ID,
    start: 10,
    end: 30,
    title: "a clip",
    reason: "why",
    timeline: { items: [], teaser: null },
    render: { status: "idle", progress: 0 },
    settings: { intro: null, outro: null },
    ...over,
  } as unknown as Clip;
  return { id: "proj000001", clips: [clip] } as unknown as Project;
}

const withBeats = (): Project =>
  makeProject({
    timeline: {
      items: [],
      teaser: null,
      beats: [
        {
          id: "bt1",
          start: 10,
          end: 20,
          role: "cold_open",
          feeling: "shock",
          treatment: "none",
        },
      ],
    },
  });

const ART: ReviewArtefacts = {
  duration: 20,
  sheets: [{ path: "/tmp/sheet-1.jpg", columns: 3, rows: 4, times: [1, 2, 3] }],
  faultFrames: [],
  transcript: "[0.0-1.0 s] hello",
  captions: [{ start: 0.5, end: 2, text: "HELLO THERE" }],
  metrics: "Duration: 20.0 s",
  cleanup: async () => {},
};

interface Script {
  /** Verdict of a critic in a round (1-based); default ok. */
  critic?: (critic: string, round: number, attempt: number) => unknown;
  /** Answer of the judge in a round; default pass. */
  judge?: (round: number) => unknown;
}

const faultsAnswer = (n: number, critic = "story") => ({
  pass: false,
  faults: Array.from({ length: n }, (_, i) => ({
    critic,
    time: i + 1,
    detail: `fault ${i + 1}`,
  })),
});

function setup(script: Script = {}, over: Partial<ReviewDeps> = {}, project = makeProject()) {
  let current = project;
  const log = {
    planCalls: [] as { faults?: ReviewFault[] }[],
    renders: 0,
    chats: [] as { system: string; user: unknown }[],
    saved: [] as ClipReview[],
    round: 0,
  };
  const criticAttempts: Record<string, number> = {};
  const deps: ReviewDeps = {
    planning: true,
    rules: "",
    images: true,
    getProject: async () => current,
    async planClip(_id, _clip, opts) {
      log.planCalls.push({ faults: opts?.faults });
      // A plan change makes the render stale.
      current = makeProject({
        timeline: {
          items: [],
          teaser: null,
          beats: withBeats().clips[0]!.timeline.beats,
        },
        render: { status: "idle", progress: 0 },
      });
      return { project: current, modelCalls: 1 };
    },
    async render() {
      log.renders++;
      current = makeProject({
        timeline: current.clips[0]!.timeline,
        render: {
          status: "done",
          progress: 1,
          file: "c.mp4",
          renderedAt: `render-${log.renders}`,
        },
      });
      return current;
    },
    qa: async () => null,
    artefacts: async () => ({ ...ART }),
    async chat(messages) {
      const system = messages[0]!.content as string;
      const user = messages[1]!.content;
      log.chats.push({ system, user });
      const critic = /(STORY|CAPTIONS|TECHNICAL) critic/.exec(system)?.[1]?.toLowerCase();
      if (critic) {
        criticAttempts[critic] = (criticAttempts[critic] ?? 0) + 1;
        return (
          script.critic?.(critic, log.round, criticAttempts[critic]!) ?? {
            verdict: "ok",
            faults: [],
          }
        );
      }
      log.round++;
      for (const key of Object.keys(criticAttempts)) delete criticAttempts[key];
      return script.judge?.(log.round) ?? { pass: true, faults: [] };
    },
    async save(_id, _clip, review) {
      log.saved.push(review);
      return current;
    },
    ...over,
  };
  return { deps, log };
}

// The judge call bumps `round`, but critics run before it in a round: critic callbacks see the previous count.
// Rounds are numbered from 1, so a critic callback in round r sees r - 1.

const qaWith = (faults: ClipQa["faults"]): ClipQa => ({
  passed: faults.length === 0,
  faults,
  loudness: -6,
  truePeak: 1,
  checkedAt: "t",
  renderedAt: "render-1",
});

describe("runReview", () => {
  test("passes in round 1: plans a clip without beats, renders once, counts every call", async () => {
    const { deps, log } = setup({}, {}, makeProject());
    await runReview(deps, "proj000001", CLIP_ID);
    expect(log.planCalls).toEqual([{ faults: undefined }]);
    expect(log.renders).toBe(1);
    const review = log.saved[0]!;
    expect(review.status).toBe("passed");
    expect(review.rounds).toBe(1);
    // planner (1) + 3 critics + judge
    expect(review.modelCalls).toBe(5);
    expect(review.faults).toEqual([]);
    expect(review.renderedAt).toBe("render-1");
  });

  test("a clip that already has beats and a finished render is not planned or rendered again", async () => {
    const project = makeProject({
      timeline: withBeats().clips[0]!.timeline,
      render: {
        status: "done",
        progress: 1,
        file: "c.mp4",
        renderedAt: "existing",
      },
    });
    const { deps, log } = setup({}, {}, project);
    await runReview(deps, "proj000001", CLIP_ID);
    expect(log.planCalls).toEqual([]);
    expect(log.renders).toBe(0);
    expect(log.saved[0]!).toMatchObject({
      status: "passed",
      rounds: 1,
      modelCalls: 4,
      renderedAt: "existing",
    });
  });

  test("stops after three rounds with needs-review and the last faults; planner gets faults after rounds 1 and 2 only", async () => {
    const counts = [3, 2, 1];
    const { deps, log } = setup({
      judge: (round) => faultsAnswer(counts[round - 1]!),
    });
    await runReview(deps, "proj000001", CLIP_ID);
    const review = log.saved[0]!;
    expect(review.status).toBe("needs-review");
    expect(review.rounds).toBe(MAX_REVIEW_ROUNDS);
    expect(review.faults).toHaveLength(1);
    // initial plan (no faults) + replans after round 1 and 2
    expect(log.planCalls.map((call) => call.faults?.length)).toEqual([undefined, 3, 2]);
    expect(log.renders).toBe(3);
    // 3 planner calls + 3 rounds x (3 critics + judge)
    expect(review.modelCalls).toBe(3 + 12);
    expect(review.renderedAt).toBe("render-3");
  });

  test("stops when the fault count does not fall", async () => {
    const { deps, log } = setup({ judge: () => faultsAnswer(2) });
    await runReview(deps, "proj000001", CLIP_ID);
    const review = log.saved[0]!;
    expect(review.status).toBe("needs-review");
    expect(review.rounds).toBe(2);
    expect(log.planCalls).toHaveLength(2);
    expect(review.faults).toHaveLength(2);
  });

  test("a pass in round 2 after one replan", async () => {
    const { deps, log } = setup({
      judge: (round) => (round === 1 ? faultsAnswer(2) : { pass: true, faults: [] }),
    });
    await runReview(deps, "proj000001", CLIP_ID);
    expect(log.saved[0]).toMatchObject({
      status: "passed",
      rounds: 2,
      faults: [],
      renderedAt: "render-2",
    });
  });

  test("without the planner feature the loop runs one round and keeps the faults", async () => {
    const { deps, log } = setup({ judge: () => faultsAnswer(2) }, { planning: false });
    await runReview(deps, "proj000001", CLIP_ID);
    expect(log.planCalls).toEqual([]);
    expect(log.saved[0]).toMatchObject({
      status: "needs-review",
      rounds: 1,
      modelCalls: 4,
    });
    expect(log.saved[0]!.faults).toHaveLength(2);
  });

  test("a malformed answer is asked again and counted; a second one marks the critic unusable", async () => {
    const retry = setup({
      critic: (critic, _round, attempt) =>
        critic === "captions" && attempt === 1 ? { verdict: "maybe" } : { verdict: "ok", faults: [] },
    });
    await runReview(retry.deps, "proj000001", CLIP_ID);
    // planner + 3 critics + 1 retry + judge
    expect(retry.log.saved[0]).toMatchObject({
      status: "passed",
      modelCalls: 6,
    });

    const broken = setup({
      critic: (critic) => (critic === "captions" ? "nonsense" : { verdict: "ok", faults: [] }),
    });
    await runReview(broken.deps, "proj000001", CLIP_ID);
    const review = broken.log.saved[0]!;
    expect(review.status).toBe("needs-review");
    // Only the unusable note remains, which is not sent to the planner: one planner call, one round.
    expect(review.rounds).toBe(1);
    expect(broken.log.planCalls).toHaveLength(1);
    expect(review.faults).toHaveLength(1);
    expect(review.faults[0]).toMatchObject({ critic: "captions", time: null });
    // planner + story + captions x2 + technical + judge
    expect(review.modelCalls).toBe(6);
  });

  test("critic faults reach the judge; critics never see the plan; rules reach critics and the judge", async () => {
    const { deps, log } = setup(
      {
        critic: (critic) =>
          critic === "story"
            ? { verdict: "faults", faults: [{ time: 4, detail: "no hook" }] }
            : { verdict: "unknown", faults: [] },
        judge: (round) => (round === 1 ? faultsAnswer(1) : { pass: true, faults: [] }),
      },
      { rules: "No music over the speech." },
      withBeats(),
    );
    await runReview(deps, "proj000001", CLIP_ID);
    for (const chat of log.chats) {
      const all = JSON.stringify(chat);
      expect(all).not.toContain("cold_open");
      expect(all).not.toContain("bt1");
      expect(all).toContain("No music over the speech.");
    }
    const judgeCall = log.chats.find((chat) => chat.system.includes("judge of a review"))!;
    expect(judgeCall.user as string).toContain("[4.0 s] no hook");
    expect(judgeCall.user as string).toContain("captions critic: unknown.");
  });

  test("images go to the critics as parts only when supported", async () => {
    const withImages = setup();
    await runReview(withImages.deps, "proj000001", CLIP_ID);
    const story = withImages.log.chats.find((chat) => chat.system.includes("STORY"))!;
    expect(Array.isArray(story.user)).toBe(true);
    expect((story.user as { type: string }[]).some((part) => part.type === "image")).toBe(true);

    const noImages = setup({}, { images: false });
    await runReview(noImages.deps, "proj000001", CLIP_ID);
    const text = noImages.log.chats.find((chat) => chat.system.includes("STORY"))!;
    expect(typeof text.user).toBe("string");
    expect(text.user as string).toContain("No pictures are attached");
  });

  test("measured faults an edit can fix fail a judge pass; loudness alone does not", async () => {
    const flash = setup(
      {},
      {
        planning: false,
        qa: async () => qaWith([{ check: "flash", time: 3, detail: "one-frame flash" }]),
      },
    );
    await runReview(flash.deps, "proj000001", CLIP_ID);
    expect(flash.log.saved[0]).toMatchObject({ status: "needs-review" });
    expect(flash.log.saved[0]!.faults[0]).toMatchObject({
      critic: "qa",
      time: 3,
    });

    const loud = setup(
      {},
      {
        planning: false,
        qa: async () => qaWith([{ check: "loudness", time: null, detail: "too loud" }]),
      },
    );
    await runReview(loud.deps, "proj000001", CLIP_ID);
    expect(loud.log.saved[0]).toMatchObject({ status: "passed", faults: [] });
  });

  test("an abort stops the loop and stores nothing", async () => {
    const controller = new AbortController();
    const { deps, log } = setup(
      {},
      {
        async render() {
          controller.abort(new Error("stop"));
          controller.signal.throwIfAborted();
          throw new Error("unreachable");
        },
      },
    );
    const stopped = await runReview(deps, "proj000001", CLIP_ID, controller.signal).catch((e: unknown) => e);
    expect((stopped as Error).message).toContain("stop");
    expect(log.saved).toEqual([]);
  });

  test("a transport error is not swallowed", async () => {
    const { deps, log } = setup(
      {},
      {
        async chat() {
          throw new Error("network down");
        },
      },
    );
    const failed = await runReview(deps, "proj000001", CLIP_ID).catch((e: unknown) => e);
    expect((failed as Error).message).toContain("network down");
    expect(log.saved).toEqual([]);
  });

  test("a fault about something no lever fixes and a caption claim the cue list contradicts never reach the planner; a fixable one does", async () => {
    const fixable = "Cut the dead gap before the reaction.";
    const missing = 'The caption "HELLO THERE" is missing at 1.0 s.';
    const { deps, log } = setup({
      critic: (critic, round) => {
        if (round > 0) return { verdict: "ok", faults: [] };
        if (critic === "story") return { verdict: "faults", faults: [{ time: 2, detail: fixable }] };
        if (critic === "captions")
          return { verdict: "faults", faults: [{ time: 1, seen: "picture 1 at 1.0 s", detail: missing }] };
        return { verdict: "ok", faults: [], unfixable: [{ time: 5, detail: "Grey overlay over the game." }] };
      },
      judge: (round) =>
        round === 1
          ? {
              pass: false,
              faults: [
                { critic: "story", time: 2, detail: fixable },
                { critic: "captions", time: 1, detail: missing },
              ],
            }
          : { pass: true, faults: [] },
    });
    await runReview(deps, "proj000001", CLIP_ID);
    // The planner heard the fixable fault only.
    expect(log.planCalls[1]!.faults).toEqual([{ critic: "story", time: 2, detail: fixable }]);
    // The judge never saw the contradicted claim: the captions critic counted as ok.
    const judgeCall = log.chats.find((chat) => chat.system.includes("judge of a review"))!;
    expect(judgeCall.user as string).toContain("captions critic: ok.");
    expect(judgeCall.user as string).not.toContain("is missing at");
    expect(log.saved[0]).toMatchObject({ status: "passed", rounds: 2 });
  });

  test("unfixable notes are stored with the review, do not block a pass and are not sent to the planner", async () => {
    const { deps, log } = setup(
      {
        critic: (critic) =>
          critic === "technical"
            ? { verdict: "ok", faults: [], unfixable: [{ time: 5, detail: "Grey overlay over the game." }] }
            : { verdict: "ok", faults: [] },
      },
      {},
      withBeats(),
    );
    await runReview(deps, "proj000001", CLIP_ID);
    expect(log.planCalls).toEqual([]);
    expect(log.saved[0]).toMatchObject({
      status: "passed",
      faults: [],
      unfixable: [{ critic: "technical", time: 5, detail: "Grey overlay over the game." }],
    });
  });

  test("a judge fault that a caption in the list contradicts is dropped; nothing left means a pass", async () => {
    const { deps, log } = setup(
      {
        judge: () => ({
          pass: false,
          faults: [{ critic: "captions", time: 1, detail: "No caption at 1.0 s." }],
        }),
      },
      {},
      withBeats(),
    );
    await runReview(deps, "proj000001", CLIP_ID);
    expect(log.planCalls).toEqual([]);
    expect(log.saved[0]).toMatchObject({ status: "passed", faults: [] });
  });

  test("critics and the judge are told what the planner can and cannot change; the captions critic gets the drawn captions", async () => {
    const { deps, log } = setup({}, {}, withBeats());
    await runReview(deps, "proj000001", CLIP_ID);
    for (const chat of log.chats) {
      expect(chat.system).toContain("cold_grade");
      expect(chat.system).toContain("It cannot change: caption wording");
    }
    const captions = log.chats.find((chat) => chat.system.includes("CAPTIONS"))!;
    const text = (captions.user as { type: string; text?: string }[]).find((part) => part.type === "text")!.text!;
    expect(text).toContain("Captions drawn (exact; output seconds):\n[0.5-2.0 s] HELLO THERE");
    expect(captions.system).toContain('"unfixable"');
  });

  test("a hand-edited timeline is reviewed as it is: no plan, no fix round, and the result says so", async () => {
    const project = makeProject({
      timeline: {
        items: [{ id: "i1", kind: "flash", start: 12, end: 12.2 }],
        teaser: null,
      } as unknown as Clip["timeline"],
      render: { status: "done", progress: 1, file: "c.mp4", renderedAt: "existing" },
    });
    const { deps, log } = setup({ judge: () => faultsAnswer(2) }, {}, project);
    await runReview(deps, "proj000001", CLIP_ID);
    expect(log.planCalls).toEqual([]);
    expect(log.renders).toBe(0);
    const review = log.saved[0]!;
    expect(review).toMatchObject({ status: "needs-review", rounds: 1, modelCalls: 4 });
    expect(review.faults).toHaveLength(2);
    expect(review.unfixable?.[0]).toMatchObject({ critic: "qa", time: null });
    expect(review.unfixable?.[0]?.detail).toContain("hand-edited");

    // A teaser alone counts as a hand edit too.
    const teaser = setup({}, {}, makeProject({ timeline: { items: [], teaser: { start: 12, end: 14 } } }));
    await runReview(teaser.deps, "proj000001", CLIP_ID);
    expect(teaser.log.planCalls).toEqual([]);
  });
});

describe("answers", () => {
  test("critic answers are parsed strictly", () => {
    expect(parseCriticAnswer({ verdict: "ok", faults: [] }, "story", 20)).toEqual({
      verdict: "ok",
      faults: [],
      unfixable: [],
    });
    expect(parseCriticAnswer({ verdict: "unknown" }, "story", 20)).toEqual({
      verdict: "unknown",
      faults: [],
      unfixable: [],
    });
    expect(
      parseCriticAnswer(
        { verdict: "faults", faults: [{ time: 99, seen: "picture 1 at 19 s", detail: " late " }] },
        "captions",
        20,
      ),
    ).toEqual({
      verdict: "faults",
      faults: [{ critic: "captions", time: 20, detail: "late" }],
      unfixable: [],
    });
  });

  test("unfixable notes are parsed leniently; a captions fault without a cited picture is discarded", () => {
    expect(
      parseCriticAnswer(
        {
          verdict: "ok",
          faults: [],
          unfixable: [{ time: 3, detail: " grey overlay " }, { time: "x", detail: "no time" }, { detail: "" }, "junk"],
        },
        "technical",
        20,
      ).unfixable,
    ).toEqual([
      { critic: "technical", time: 3, detail: "grey overlay" },
      { critic: "technical", time: null, detail: "no time" },
    ]);
    expect(parseCriticAnswer({ verdict: "faults", faults: [{ time: 1, detail: "x" }] }, "captions", 20)).toEqual({
      verdict: "ok",
      faults: [],
      unfixable: [],
    });
    // Other critics are not held to it.
    expect(parseCriticAnswer({ verdict: "faults", faults: [{ time: 1, detail: "x" }] }, "story", 20).verdict).toBe(
      "faults",
    );
  });

  test("a caption claim is contradicted by the cue list, not by guesswork", () => {
    const lines = [
      { start: 0.05, end: 1.4, text: "WHAT THE FUCK?" },
      { start: 6, end: 7, text: "OKAY" },
    ];
    const claim = (time: number | null, detail: string): ReviewFault => ({ critic: "captions", time, detail });
    // The real run: "missing at 0.0-1.0 s" while the caption is drawn from 0.05 s.
    expect(contradictsCaptions(claim(0, 'The caption "WHAT THE FUCK?" is missing at 0.0-1.0 s.'), lines)).toBe(true);
    expect(contradictsCaptions(claim(0.6, "Captions are not shown here."), lines)).toBe(true);
    expect(contradictsCaptions(claim(null, 'Burn in the phrase "what the fuck" at the start.'), lines)).toBe(true);
    // No caption covers 4 s and the phrase is not near it.
    expect(contradictsCaptions(claim(4, "The caption is missing at 4.0 s."), lines)).toBe(false);
    expect(contradictsCaptions(claim(4, 'The caption "OKAY" is missing at 4.0 s.'), lines)).toBe(false);
    // Not a "missing" claim, and not a captions critic: left to the judge.
    expect(contradictsCaptions(claim(0.6, "The caption covers the facecam."), lines)).toBe(false);
    expect(contradictsCaptions({ critic: "story", time: 0.6, detail: "Caption is missing." }, lines)).toBe(false);
    // Captions off: nothing is drawn, nothing to fault.
    expect(contradictsCaptions(claim(4, "The caption is too small."), null)).toBe(true);
  });

  test("the caption list follows the render's cues and time map", () => {
    const clip = {
      start: 10,
      end: 20,
      timeline: { items: [], teaser: null },
      settings: { subtitles: true, captionStyle: "pop" },
    };
    const words = [
      { text: "hello", start: 10.5, end: 10.9 },
      { text: "there", start: 11, end: 11.4 },
      { text: "later", start: 15, end: 15.4 },
    ];
    const map = buildTimeMap(clip);
    const lines = captionLines(clip, words, map)!;
    expect(lines.map((line) => line.text)).toEqual(["HELLO THERE", "LATER"]);
    expect(lines[0]!.start).toBeCloseTo(0.5, 2);
    expect(lines[1]!.start).toBeCloseTo(5, 2);
    expect(formatCaptionLines(lines)).toContain("HELLO THERE");
    // Reordered beats move the caption with its sound.
    const reordered = {
      ...clip,
      timeline: {
        items: [],
        teaser: null,
        beats: [
          { id: "a", start: 15, end: 16, role: "payoff", feeling: "shock", treatment: "none" },
          { id: "b", start: 10, end: 12, role: "setup", feeling: "calm", treatment: "none" },
        ],
      },
    } as unknown as typeof clip;
    const moved = captionLines(reordered, words, buildTimeMap(reordered))!;
    expect(moved.map((line) => line.text)).toEqual(["LATER", "HELLO THERE"]);
    expect(moved[1]!.start).toBeCloseTo(1.5, 2);
    expect(captionLines({ ...clip, settings: { subtitles: false, captionStyle: "pop" } }, words, map)).toBeNull();
    expect(formatCaptionLines(null)).toContain("switched off");
    expect(formatCaptionLines([])).toBe("(no caption is drawn)");
  });

  test("malformed critic answers are rejected", () => {
    for (const bad of [
      null,
      [],
      { verdict: "faults", faults: [] },
      { verdict: "ok", faults: [{ time: 1, detail: "x" }] },
      { verdict: "faults", faults: [{ time: "1", detail: "x" }] },
      { verdict: "faults", faults: [{ time: 1, detail: "" }] },
      {
        verdict: "faults",
        faults: Array.from({ length: 6 }, () => ({ time: 1, detail: "x" })),
      },
      { verdict: "great", faults: [] },
    ]) {
      expect(() => parseCriticAnswer(bad, "story", 20)).toThrow(ReviewFormatError);
    }
  });

  test("judge answers are parsed strictly", () => {
    expect(parseJudgeAnswer({ pass: true, faults: [] }, 20)).toEqual({
      pass: true,
      faults: [],
    });
    expect(
      parseJudgeAnswer(
        {
          pass: false,
          faults: [{ critic: "qa", time: null, detail: "flash" }],
        },
        20,
      ).faults,
    ).toEqual([{ critic: "qa", time: null, detail: "flash" }]);
    for (const bad of [
      { pass: "yes", faults: [] },
      { pass: true, faults: [{ critic: "story", time: 1, detail: "x" }] },
      { pass: false, faults: [] },
      { pass: false, faults: [{ critic: "boss", time: 1, detail: "x" }] },
    ]) {
      expect(() => parseJudgeAnswer(bad, 20)).toThrow(ReviewFormatError);
    }
  });
});

describe("spoken transcript", () => {
  const words = [
    { text: "one", start: 10, end: 10.4, speaker: "streamer" as const },
    { text: "two", start: 12, end: 12.4, speaker: "streamer" as const },
    { text: "three", start: 14, end: 14.5, speaker: "other" as const },
    { text: "outside", start: 40, end: 41 },
  ];

  test("words follow the output order of the segments, rates and repeats", () => {
    // Source 14-16 plays first (slowed to half speed, so it lasts 4 s), then 10-12 and 10-11 again.
    const spoken = spokenWords(words, [
      { srcStart: 14, srcEnd: 16, outStart: 0, rate: 0.5 },
      { srcStart: 10, srcEnd: 12, outStart: 4, rate: 1 },
      { srcStart: 10, srcEnd: 11, outStart: 6, rate: 1 },
    ]);
    expect(spoken.map((word) => [word.text, word.start])).toEqual([
      ["three", 0],
      ["one", 4],
      ["one", 6],
    ]);
    expect(spoken[0]!.end).toBeCloseTo(1, 5);
    expect(formatSpoken(spoken)).toContain("other: three");
  });

  test("lines break on pauses and speaker changes; an empty clip says so", () => {
    const text = formatSpoken(spokenWords(words, [{ srcStart: 10, srcEnd: 16, outStart: 0, rate: 1 }]));
    expect(text.split("\n")).toEqual([
      "[0.0-0.4 s] streamer: one",
      "[2.0-2.4 s] streamer: two",
      "[4.0-4.5 s] other: three",
    ]);
    expect(formatSpoken([])).toBe("(nobody speaks)");
  });

  test("metrics list speech share, longest silence and measured faults", () => {
    const spoken = spokenWords(words, [{ srcStart: 10, srcEnd: 16, outStart: 0, rate: 1 }]);
    const qa: ClipQa = {
      passed: false,
      faults: [{ check: "black", time: 2.5, detail: "black frame" }],
      loudness: -13.5,
      truePeak: -1.5,
      checkedAt: "t",
      renderedAt: "r",
    };
    const text = formatMetrics(6, spoken, qa);
    expect(text).toContain("Duration: 6.0 s");
    expect(text).toContain("Longest stretch without speech: 1.6 s");
    expect(text).toContain("Integrated loudness: -13.5 LUFS");
    expect(text).toContain("black at 2.5 s: black frame");
    expect(formatMetrics(6, spoken, null)).toContain("not available");
  });
});

// ---------------------------------------------------------------------------------------------
// Real parts
// ---------------------------------------------------------------------------------------------

describe("reviewClip gate", () => {
  test("refuses without the review feature", async () => {
    expect(await reviewClip("proj000001", CLIP_ID).catch((e: unknown) => e)).toBeInstanceOf(ValidationError);
  });
});

describe("saveReview", () => {
  test("stores a needs-review verdict on the clip and keeps the clip", async () => {
    const project = await createProject("/tmp/none.mp4");
    await updateProject(project.id, (p) => {
      p.clips.push({
        id: CLIP_ID,
        title: "t",
        settings: {},
        timeline: structuredClone(EMPTY_TIMELINE),
      } as unknown as Clip);
    });
    const review: ClipReview = {
      status: "needs-review",
      rounds: 3,
      modelCalls: 15,
      faults: [{ critic: "story", time: 4, detail: "no hook" }],
      reviewedAt: "2026-11-20T00:00:00.000Z",
      renderedAt: "2026-11-20T00:00:00.000Z",
    };
    await saveReview(project.id, CLIP_ID, review);
    const stored = (await getProject(project.id)).clips[0]!;
    expect(stored.review).toEqual(review);
    expect(stored.id).toBe(CLIP_ID);
  });
});

async function size(path: string): Promise<{ width: number; height: number }> {
  const { stdout } = await run(BIN.ffprobe, [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "json",
    path,
  ]);
  return (JSON.parse(stdout) as { streams: { width: number; height: number }[] }).streams[0]!;
}

describe("contact sheets", () => {
  let dir = "";
  let video = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "gclip-sheet-"));
    video = join(dir, "clip.mp4");
    await run(BIN.ffmpeg, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x284:r=30:d=8",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      video,
    ]);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test("samples at even output times and splits into grids", () => {
    expect(sampleTimes(8, 4)).toEqual([1, 3, 5, 7]);
  });

  test("writes a full grid, a short last grid and merged fault frames", async () => {
    const result = await makeContactSheets(video, {
      outDir: dir,
      tileWidth: 80,
      frames: 14,
      faultTimes: [5, 1, 1.1, 7.99],
    });
    expect(result.duration).toBeCloseTo(8, 1);
    expect(result.sheets.map((sheet) => sheet.times.length)).toEqual([12, 2]);
    expect(result.sheets[0]!.times[0]).toBeCloseTo(8 / 14 / 2, 5);
    // 3 tiles of 80 px and 4 tiles of 142 px, with 2 px padding between them.
    expect(await size(result.sheets[0]!.path)).toEqual({
      width: 3 * 80 + 2 * 2,
      height: 4 * 142 + 3 * 2,
    });
    expect(await Bun.file(result.sheets[1]!.path).exists()).toBe(true);
    const times = result.faultFrames.map((frame) => frame.time);
    expect(times.slice(0, 2)).toEqual([1, 5]);
    expect(times).toHaveLength(3);
    expect(times[2]).toBeCloseTo(7.95, 1);
    for (const frame of result.faultFrames) {
      const bytes = new Uint8Array(await Bun.file(frame.path).arrayBuffer());
      expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
    }
  });

  test("a last sheet with one tile close to the end of a limited-range video is written", async () => {
    // ffmpeg 9 refuses to encode such a sheet as JPEG unless it is converted ("Non full-range YUV is non-standard").
    const long = join(dir, "long-tv.mp4");
    await run(BIN.ffmpeg, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x284:r=30:d=26",
      "-vf",
      "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
      "-color_range",
      "tv",
      "-colorspace",
      "bt709",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-x264-params",
      "range=tv:colormatrix=bt709",
      long,
    ]);
    // 25 tiles of a 26 s video: the 25th is at 25.48 s, half a second before the end.
    const result = await makeContactSheets(long, { outDir: dir, tileWidth: 80, frames: 25 });
    expect(result.sheets.map((sheet) => sheet.times.length)).toEqual([12, 12, 1]);
    for (const sheet of result.sheets) {
      const bytes = new Uint8Array(await Bun.file(sheet.path).arrayBuffer());
      expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
    }
  });
});

describe("contact sheet labels", () => {
  test("each tile gets its output second in the top-left corner; the other tiles stay untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gclip-label-"));
    try {
      const path = join(dir, "sheet.jpg");
      const canvas = createCanvas(3 * 80 + 2 * 2, 4 * 142 + 3 * 2);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#808080";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await Bun.write(path, await canvas.encode("jpeg", 95));
      await labelTiles(path, [1.5, 2.5], 3, 4);

      const image = await loadImage(path);
      const read = createCanvas(image.width, image.height).getContext("2d");
      read.drawImage(image, 0, 0);
      const luma = (x: number, y: number) => read.getImageData(x, y, 1, 1).data[0]!;
      // Label background of tile 0 and tile 1; tile 2 and the first tile of row 2 are plain grey.
      expect(luma(1, 1)).toBeLessThan(60);
      expect(luma(82 + 1, 1)).toBeLessThan(60);
      expect(luma(164 + 1, 1)).toBeGreaterThan(110);
      expect(luma(1, 144 + 1)).toBeGreaterThan(110);
      // The text is white somewhere inside the first label.
      let brightest = 0;
      for (let x = 0; x < 40; x++) for (let y = 0; y < 20; y++) brightest = Math.max(brightest, luma(x, y));
      expect(brightest).toBeGreaterThan(200);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
