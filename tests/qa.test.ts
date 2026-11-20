import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BIN } from "../src/core/config";
import { run } from "../src/core/exec";
import { describeQa, findFlashes, measureQa, qaClip, type QaMeasureInput } from "../src/core/qa";
import { rulesPath } from "../src/core/rules";
import { buildTimeMap } from "../src/shared/timemap";
import type { Beat, ClipTimeline, QaCheck, TimelineItem } from "../src/shared/types";

const beat = (id: string, start: number, end: number): Beat => ({
  id,
  start,
  end,
  role: "build",
  feeling: "calm",
  treatment: "none",
});

let dir = "";

const TARGET = -14;
/** Boost that brings ffmpeg's default 440 Hz sine (-21.8 LUFS) to the target. */
const ON_TARGET = "volume=7.8dB";
const VIDEO = "testsrc2=s=160x284:r=30:d=6";

async function ff(args: string[]): Promise<void> {
  await run(BIN.ffmpeg, ["-y", "-hide_banner", "-loglevel", "error", ...args]);
}

/** A 6 s clip: `video` (extra filters on testsrc2) and `audio` (a lavfi graph ending in the audio stream). */
async function makeClip(name: string, video: string, audio: string): Promise<string> {
  const path = join(dir, `${name}.mp4`);
  await ff([
    "-f",
    "lavfi",
    "-i",
    VIDEO,
    "-filter_complex",
    `[0:v]${video || "null"}[v];${audio}[a]`,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-t",
    "6",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    path,
  ]);
  return path;
}

const tone = (volume: string) => `sine=f=440:d=6,${volume}`;

const input = (path: string, over: Partial<QaMeasureInput> = {}): QaMeasureInput => ({
  path,
  bookends: [],
  intended: [],
  speech: [],
  effects: [],
  target: TARGET,
  ...over,
});

const checks = (faults: { check: QaCheck }[]) => faults.map((fault) => fault.check);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gclip-qa-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("measureQa", () => {
  test("a clean clip has no faults", async () => {
    const path = await makeClip("clean", "", tone(ON_TARGET));
    const result = await measureQa(input(path));
    expect(result.faults).toEqual([]);
    expect(result.loudness).toBeGreaterThan(TARGET - 1);
    expect(result.loudness).toBeLessThan(TARGET + 1);
    expect(result.truePeak).toBeLessThan(-1);
  });

  test("a one-frame black insert is exactly one fault", async () => {
    const path = await makeClip(
      "black",
      "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='eq(n,90)'",
      tone(ON_TARGET),
    );
    const { faults } = await measureQa(input(path));
    expect(faults).toHaveLength(1);
    expect(["flash", "black"]).toContain(faults[0]!.check);
    expect(faults[0]!.time).toBeCloseTo(3, 1);
  });

  test("a one-frame white flash is a flash fault", async () => {
    const path = await makeClip(
      "white",
      "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(n,90)'",
      tone(ON_TARGET),
    );
    const { faults } = await measureQa(input(path));
    expect(checks(faults)).toEqual(["flash"]);
    expect(faults[0]!.time).toBeCloseTo(3, 1);
  });

  test("a flash inside an intended range is ignored", async () => {
    const path = await makeClip(
      "intended",
      "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='eq(n,90)'",
      tone(ON_TARGET),
    );
    const { faults } = await measureQa(input(path, { intended: [{ start: 2.9, end: 3.2 }] }));
    expect(faults).toEqual([]);
  });

  test("a hard cut is not a flash", async () => {
    const path = join(dir, "cut.mp4");
    await ff([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x284:r=30:d=3",
      "-f",
      "lavfi",
      "-i",
      "mandelbrot=s=160x284:r=30",
      "-f",
      "lavfi",
      "-i",
      tone(ON_TARGET),
      "-filter_complex",
      "[1:v]trim=duration=3,setpts=PTS-STARTPTS[b];[0:v][b]concat=n=2:v=1:a=0[v]",
      "-map",
      "[v]",
      "-map",
      "2:a",
      "-t",
      "6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      path,
    ]);
    const { faults } = await measureQa(input(path));
    expect(faults).toEqual([]);
  });

  test("a frozen range is exactly one fault", async () => {
    const path = join(dir, "frozen.mp4");
    await ff([
      "-f",
      "lavfi",
      "-i",
      VIDEO,
      "-f",
      "lavfi",
      "-i",
      VIDEO,
      "-f",
      "lavfi",
      "-i",
      tone(ON_TARGET),
      "-filter_complex",
      "[0:v][1:v]freezeframes=first=60:last=119:replace=60[v]",
      "-map",
      "[v]",
      "-map",
      "2:a",
      "-t",
      "6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      path,
    ]);
    const { faults } = await measureQa(input(path));
    expect(checks(faults)).toEqual(["frozen"]);
    expect(faults[0]!.time).toBeCloseTo(2, 1);
    const ignored = await measureQa(input(path, { bookends: [{ start: 1.5, end: 4.5 }] }));
    expect(ignored.faults).toEqual([]);
  });

  test("a too-loud tone breaks the loudness and true-peak checks", async () => {
    const path = await makeClip("loud", "", tone("volume=7.5"));
    const { faults, loudness, truePeak } = await measureQa(input(path));
    expect(checks(faults)).toEqual(["loudness", "truePeak"]);
    expect(loudness).toBeGreaterThan(TARGET + 2);
    expect(truePeak).toBeGreaterThan(-1);
  });

  test("a tone far below the target breaks the loudness check only", async () => {
    const path = await makeClip("quiet", "", tone("volume=0.5"));
    const { faults } = await measureQa(input(path));
    expect(checks(faults)).toEqual(["loudness"]);
  });

  test("a sound much louder than the speech is exactly one fault", async () => {
    // Speech (a quiet tone) for the whole clip; a loud second tone joins it from 3 s to 4.5 s.
    const audio =
      "sine=f=440:d=6,volume=2.45[s];sine=f=880:d=6,volume='7.2*between(t,3,4.5)':eval=frame[fx];" +
      "[s][fx]amix=inputs=2:normalize=0,alimiter=limit=0.97";
    const path = await makeClip("over", "", audio);
    const speech = [{ start: 0, end: 6 }];
    const effects = [{ start: 3, end: 4.5 }];
    const { faults } = await measureQa(input(path, { speech, effects, target: -8 }));
    const over = faults.filter((fault) => fault.check === "soundOverVoice");
    expect(over).toHaveLength(1);
    expect(over[0]!.time).toBe(3);
    // The same clip without declaring the sound: nothing to compare.
    const plain = await measureQa(input(path, { speech, target: -8 }));
    expect(checks(plain.faults)).not.toContain("soundOverVoice");
  });

  test("a clip without audio skips the sound checks", async () => {
    const path = join(dir, "silent-track.mp4");
    await ff(["-f", "lavfi", "-i", VIDEO, "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", path]);
    const result = await measureQa(input(path));
    expect(result).toEqual({ faults: [], loudness: null, truePeak: null });
  });

  test("caption cues on silence are faults only when the rule is on", async () => {
    // Speech at 1–2 s and 4–5 s; the second cue at 3.5 s lands in the silent gap.
    const audio = "sine=f=440:d=6,volume='2.45*(between(t,1,2)+between(t,4,5))':eval=frame";
    const path = await makeClip("caption-sync", "", audio);
    const captionStarts = [1.1, 3.5];

    const off = await measureQa(input(path, { captionStarts }));
    expect(checks(off.faults)).not.toContain("captionSync");

    await Bun.write(rulesPath(), JSON.stringify({ disabled: [], thresholds: {} }));
    try {
      const on = await measureQa(input(path, { captionStarts }));
      const sync = on.faults.filter((fault) => fault.check === "captionSync");
      expect(sync).toHaveLength(1);
      expect(sync[0]!.time).toBeCloseTo(3.5, 1);
    } finally {
      await rm(rulesPath(), { force: true });
    }
  });

  test("rules skip disabled checks and override thresholds", async () => {
    const flash = await makeClip(
      "rules-flash",
      "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(n,90)'",
      tone(ON_TARGET),
    );
    await Bun.write(rulesPath(), JSON.stringify({ disabled: ["flash"], thresholds: {} }));
    try {
      expect(checks((await measureQa(input(flash))).faults)).not.toContain("flash");
    } finally {
      await rm(rulesPath(), { force: true });
    }

    const loud = await makeClip("rules-loud", "", tone("volume=7.5"));
    await Bun.write(
      rulesPath(),
      JSON.stringify({ disabled: [], thresholds: { LOUDNESS_TOLERANCE: 20, TRUE_PEAK_LIMIT: 10 } }),
    );
    try {
      const faults = checks((await measureQa(input(loud))).faults);
      expect(faults).not.toContain("loudness");
      expect(faults).not.toContain("truePeak");
    } finally {
      await rm(rulesPath(), { force: true });
    }
  });
});

const frames = (diffs: number[]) => diffs.map((diff, i) => ({ time: i / 30, diff }));

describe("findFlashes", () => {
  test("two jumps one frame apart with calm around are a flash", () => {
    expect(findFlashes(frames([1, 1, 40, 40, 1, 1]))).toEqual([2 / 30]);
  });

  test("one jump (a cut) and two-frame gaps are not", () => {
    expect(findFlashes(frames([1, 1, 40, 1, 1, 1]))).toEqual([]);
    expect(findFlashes(frames([1, 40, 1, 40, 1, 1]))).toEqual([]);
  });

  test("constant fast motion is not", () => {
    expect(findFlashes(frames([30, 30, 30, 30, 30, 30]))).toEqual([]);
  });
});

/** Where a source range plays in the finished file, as QA maps it (intro, teaser copy, clip, outro). */
const toOutput = (
  clip: { start: number; end: number; timeline: ClipTimeline },
  extras: { introDuration?: number; outroDuration?: number },
  range: { start: number; end: number },
) =>
  buildTimeMap(clip, extras)
    .rangeToOutput(range.start, range.end)
    .map((piece) => ({ start: piece.outStart, end: piece.outEnd }));

describe("QA time mapping", () => {
  const plain = { start: 100, end: 120, timeline: { items: [], teaser: null } };

  test("a plain clip: output time = source time - clip start", () => {
    expect(toOutput(plain, {}, { start: 105, end: 110 })).toEqual([{ start: 5, end: 10 }]);
  });

  test("ranges are clipped to the clip, and fully outside ones vanish", () => {
    expect(toOutput(plain, {}, { start: 95, end: 102 })).toEqual([{ start: 0, end: 2 }]);
    expect(toOutput(plain, {}, { start: 130, end: 140 })).toEqual([]);
  });

  test("intro and teaser push the clip back; a range in the teaser plays twice", () => {
    const clip = { ...plain, timeline: { items: [], teaser: { start: 108, end: 111 } } };
    const extras = { introDuration: 2, outroDuration: 4 };
    // Teaser segment: output 2..5 shows clip 8..11; clip segment starts at 5.
    expect(toOutput(clip, extras, { start: 109, end: 110 })).toEqual([
      { start: 3, end: 4 },
      { start: 14, end: 15 },
    ]);
    expect(toOutput(clip, extras, { start: 102, end: 104 })).toEqual([{ start: 7, end: 9 }]);
    // Half in the teaser: the clipped part is copied.
    expect(toOutput(clip, extras, { start: 110, end: 113 })).toEqual([
      { start: 4, end: 5 },
      { start: 15, end: 18 },
    ]);
  });

  test("with beats the output follows beat order and the teaser is ignored", () => {
    const clip = {
      start: 100,
      end: 112,
      timeline: {
        items: [],
        teaser: { start: 101, end: 103 },
        beats: [beat("b1", 108, 112), beat("b2", 100, 102)],
      },
    };
    expect(toOutput(clip, {}, { start: 109, end: 110 })).toEqual([{ start: 1, end: 2 }]);
    expect(toOutput(clip, {}, { start: 100, end: 101 })).toEqual([{ start: 4, end: 5 }]);
    // Source 103..107 is cut.
    expect(toOutput(clip, {}, { start: 103, end: 107 })).toEqual([]);
  });
});

describe("qaClip with beats", () => {
  const settings = { intro: null, outro: null };
  const beats = [beat("b1", 108, 112), beat("b2", 100, 102)];
  const clipOf = (items: TimelineItem[]) => ({
    start: 100,
    end: 112,
    timeline: { items, teaser: null, beats },
    settings,
  });
  const qa = (path: string, items: TimelineItem[]) =>
    qaClip({ path, clip: clipOf(items), words: [], libraryDir: dir, target: TARGET, renderedAt: "" });

  test("a black frame is intended when a flash item maps onto it, and a fault when it does not", async () => {
    // Black frame at output 3.0 s = source 111.0 s (the first beat plays 108..112 first).
    const path = await makeClip(
      "beats-black",
      "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='eq(n,90)'",
      tone(ON_TARGET),
    );
    const flash: TimelineItem = { id: "f", kind: "flash", start: 110.95, end: 111.1, color: "#000000" };
    expect((await qa(path, [flash])).faults).toEqual([]);
    // The same item placed where a plain "source - clip start" mapping would put it (source 103) is cut by the plan.
    const wrong: TimelineItem = { id: "f", kind: "flash", start: 102.95, end: 103.1, color: "#000000" };
    const missed = await qa(path, [wrong]);
    expect(missed.faults).toHaveLength(1);
    expect(missed.faults[0]!.time).toBeCloseTo(3, 1);
  });

  test("caption cues follow the beats and land on speech", async () => {
    // Speech at output 0.5–1.5 s (beat one) and 4.5–5.5 s (beat two); the words match those positions.
    const audio = "sine=f=440:d=6,volume='2.45*(between(t,0.5,1.5)+between(t,4.5,5.5))':eval=frame";
    const path = await makeClip("beats-captions", "", audio);
    const words = [
      { text: "first", start: 108.5, end: 109.5 },
      { text: "second", start: 100.5, end: 101.5 },
    ];
    await Bun.write(rulesPath(), JSON.stringify({ disabled: [], thresholds: {} }));
    try {
      const result = await qaClip({
        path,
        clip: {
          start: 100,
          end: 112,
          timeline: { items: [], teaser: null, beats },
          settings: { intro: null, outro: null, subtitles: true, captionStyle: "pop" },
        },
        words,
        libraryDir: dir,
        target: TARGET,
        renderedAt: "",
      });
      expect(checks(result.faults)).not.toContain("captionSync");
    } finally {
      await rm(rulesPath(), { force: true });
    }
  });

  test("the cut between two beats is not a fault", async () => {
    // Hard cut at output 4.0 s.
    const path = join(dir, "beats-cut.mp4");
    await ff([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x284:r=30:d=4",
      "-f",
      "lavfi",
      "-i",
      "mandelbrot=s=160x284:r=30",
      "-f",
      "lavfi",
      "-i",
      tone(ON_TARGET),
      "-filter_complex",
      "[1:v]trim=duration=2,setpts=PTS-STARTPTS[b];[0:v][b]concat=n=2:v=1:a=0[v]",
      "-map",
      "[v]",
      "-map",
      "2:a",
      "-t",
      "6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      path,
    ]);
    expect((await qa(path, [])).faults).toEqual([]);
  });
});

describe("describeQa", () => {
  const base = { loudness: null, truePeak: null, checkedAt: "", renderedAt: "" };
  test("never checked, passed, faults", () => {
    expect(describeQa(undefined)).toBe("-");
    expect(describeQa({ ...base, passed: true, faults: [] })).toBe("ok");
    const fault = { check: "flash" as const, time: 1, detail: "x" };
    expect(describeQa({ ...base, passed: false, faults: [fault] })).toBe("1 fault");
    expect(describeQa({ ...base, passed: false, faults: [fault, fault, fault] })).toBe("3 faults");
  });
});
