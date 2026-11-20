import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  analyzeEvents,
  eventsFromMetadata,
  impactLabel,
  loadOrAnalyzeEvents,
  parseMetadata,
  quietShare,
} from "../src/core/analyze";
import { editMessages, type EditInput } from "../src/core/autoedit";
import { BIN, type ProjectPaths } from "../src/core/config";
import { run } from "../src/core/exec";
import { formatTranscript, llmPrompt } from "../src/core/highlights";
import type { SourceEvents, Transcript } from "../src/shared/types";

/** What `metadata=mode=print` writes for the video branch: scdet score on every frame, freezedetect on some. */
const VIDEO_TEXT = `frame:0    pts:0       pts_time:0
lavfi.scd.mafd=0.000
lavfi.scd.score=0.000
lavfi.freezedetect.freeze_start=0
frame:1    pts:1       pts_time:0.1
lavfi.scd.mafd=0.010
lavfi.scd.score=0.010
frame:2    pts:2       pts_time:0.2
lavfi.scd.mafd=30.000
lavfi.scd.score=30.000
lavfi.scd.time=0.2
lavfi.freezedetect.freeze_duration=0.2
lavfi.freezedetect.freeze_end=0.2
frame:3    pts:3       pts_time:0.3
lavfi.scd.mafd=0.5
lavfi.scd.score=0.5
`;

const bassFrame = (index: number, db: string) =>
  `frame:${index}    pts:${index * 200}     pts_time:${(index * 0.05).toFixed(2)}\nlavfi.astats.Overall.RMS_level=${db}\n`;

/** One second of quiet low band (-60 dB), then a thud at 1.0 s (-12 dB) that fades. */
const BASS_TEXT = [
  ...Array.from({ length: 20 }, (_, i) => bassFrame(i, "-60.000000")),
  bassFrame(20, "-12.000000"),
  bassFrame(21, "-20.000000"),
  bassFrame(22, "-inf"),
].join("");

const SILENCE_TEXT = `frame:3    pts:2400    pts_time:0.3
lavfi.silence_start=0.05
frame:9    pts:7200    pts_time:0.9
lavfi.silence_end=0.9
lavfi.silence_duration=0.85
frame:30   pts:24000   pts_time:3
lavfi.silence_start=2.5
`;

describe("parseMetadata", () => {
  test("reads headers and key=value lines", () => {
    const frames = parseMetadata(VIDEO_TEXT);
    expect(frames).toHaveLength(4);
    expect(frames[2]).toEqual({
      time: 0.2,
      values: {
        "lavfi.scd.mafd": "30.000",
        "lavfi.scd.score": "30.000",
        "lavfi.scd.time": "0.2",
        "lavfi.freezedetect.freeze_duration": "0.2",
        "lavfi.freezedetect.freeze_end": "0.2",
      },
    });
  });

  test("ignores stray lines before the first header and an empty text", () => {
    expect(parseMetadata("")).toEqual([]);
    expect(parseMetadata("lavfi.x=1\nframe:0 pts:0 pts_time:1.5\nlavfi.y=2\n")).toEqual([
      { time: 1.5, values: { "lavfi.y": "2" } },
    ]);
  });
});

describe("eventsFromMetadata", () => {
  const events = eventsFromMetadata(
    { bass: parseMetadata(BASS_TEXT), silence: parseMetadata(SILENCE_TEXT), video: parseMetadata(VIDEO_TEXT) },
    4,
  );

  test("an impact needs both a bass onset and a visual jolt at the same moment", () => {
    // The jolt is at 0.2 s and the thud at 1.0 s: too far apart.
    expect(events.impacts).toEqual([]);
    const together = eventsFromMetadata(
      {
        bass: parseMetadata(BASS_TEXT),
        silence: [],
        video: parseMetadata("frame:20 pts:20 pts_time:1.0\nlavfi.scd.score=25.000\n"),
      },
      4,
    );
    expect(together.impacts).toHaveLength(1);
    expect(together.impacts[0]!.time).toBeCloseTo(1, 5);
    expect(together.impacts[0]!.strength).toBeGreaterThan(0.5);
    expect(together.impacts[0]!.strength).toBeLessThanOrEqual(1);
  });

  test("a bass onset alone is not an impact", () => {
    const lonely = eventsFromMetadata({ bass: parseMetadata(BASS_TEXT), silence: [], video: [] }, 4);
    expect(lonely.impacts).toEqual([]);
  });

  test("quiet ranges pair start and end; an open one runs to the end", () => {
    expect(events.quiet).toEqual([
      { start: 0.05, end: 0.9 },
      { start: 2.5, end: 4 },
    ]);
  });

  test("frozen ranges come from freezedetect", () => {
    expect(events.frozen).toEqual([{ start: 0, end: 0.2 }]);
  });
});

describe("event marks", () => {
  const events: SourceEvents = {
    impacts: [
      { time: 10, strength: 0.7 },
      { time: 10.5, strength: 0.4 },
      { time: 30, strength: 0.9 },
    ],
    quiet: [{ start: 20, end: 28 }],
    frozen: [],
  };

  test("impactLabel counts impacts in the range", () => {
    expect(impactLabel(events, 29, 31)).toBe("IMPACT");
    expect(impactLabel(events, 9, 11)).toBe("IMPACT x2");
    expect(impactLabel(events, 11, 29)).toBeNull();
    expect(impactLabel(null, 0, 100)).toBeNull();
    expect(impactLabel(undefined, 0, 100)).toBeNull();
  });

  test("quietShare is the quiet fraction of a range", () => {
    expect(quietShare(events, 20, 28)).toBe(1);
    expect(quietShare(events, 18, 22)).toBe(0.5);
    expect(quietShare(events, 0, 10)).toBe(0);
    expect(quietShare(events, 5, 5)).toBe(0);
  });
});

const SEGMENTS = [
  { start: 9, end: 11, text: "what was that", words: [] },
  { start: 40, end: 42, text: "okay then", words: [] },
];
const transcript: Transcript = { language: "en", model: "test", segments: SEGMENTS };

describe("transcript marks for the AI", () => {
  const events: SourceEvents = {
    impacts: [
      { time: 10, strength: 0.7 },
      { time: 25, strength: 0.6 },
    ],
    quiet: [{ start: 14, end: 24 }],
    frozen: [],
  };

  test("formatTranscript without events is exactly what it was", () => {
    expect(formatTranscript(transcript, null, undefined, null)).toBe(formatTranscript(transcript, null));
    expect(formatTranscript(transcript, null)).toBe(
      ["[00:09.0 -> 00:11.0] what was that", "[00:40.0 -> 00:42.0] okay then"].join("\n"),
    );
  });

  test("with events, spoken lines carry IMPACT and no-speech gaps carry IMPACT and quiet", () => {
    expect(formatTranscript(transcript, null, undefined, events)).toBe(
      [
        "[00:09.0 -> 00:11.0] what was that (IMPACT)",
        "[00:11.0 -> 00:40.0] (no speech, IMPACT)",
        "[00:40.0 -> 00:42.0] okay then",
      ].join("\n"),
    );
    const quietOnly: SourceEvents = { impacts: [], quiet: [{ start: 12, end: 39 }], frozen: [] };
    expect(formatTranscript(transcript, null, undefined, quietOnly)).toContain(
      "[00:11.0 -> 00:40.0] (no speech, quiet)",
    );
  });

  test("an impact in a short gap between spoken lines still gets its own line", () => {
    const close: Transcript = {
      language: "en",
      model: "test",
      segments: [
        { start: 9, end: 11, text: "what was that", words: [] },
        { start: 13, end: 15, text: "okay then", words: [] },
      ],
    };
    const gapImpact: SourceEvents = { impacts: [{ time: 12, strength: 0.8 }], quiet: [], frozen: [] };
    expect(formatTranscript(close, null, undefined, gapImpact)).toBe(
      [
        "[00:09.0 -> 00:11.0] what was that",
        "[00:11.0 -> 00:13.0] (no speech, IMPACT)",
        "[00:13.0 -> 00:15.0] okay then",
      ].join("\n"),
    );
  });

  test("llmPrompt mentions the marks only when asked", () => {
    const chunk = { text: "[00:09.0 -> 00:11.0] what was that", start: 9, end: 11 };
    const options = { language: "en", clipCount: 1, minDuration: 15, maxDuration: 60 };
    const plain = llmPrompt("Title", transcript, options, chunk, 1);
    expect(llmPrompt("Title", transcript, options, chunk, 1, undefined, false)).toBe(plain);
    expect(plain).not.toContain("IMPACT");
    const withEvents = llmPrompt("Title", transcript, options, chunk, 1, undefined, true);
    expect(withEvents).toContain('"IMPACT" marks');
    // Only that one line is added.
    expect(withEvents.split("\n")).toHaveLength(plain.split("\n").length + 1);
  });

  const editInput = (events?: SourceEvents | null): EditInput => ({
    start: 8,
    end: 38,
    title: "t",
    reason: "r",
    transcript,
    loudness: null,
    library: [],
    focus: { face: { x: 0.5, y: 0.2 }, action: { x: 0.5, y: 0.6 }, centre: { x: 0.5, y: 0.5 } },
    events,
  });
  const userText = (input: EditInput) => editMessages(input, "guidance")[1]!.content;

  test("the edit prompt is unchanged without events", () => {
    const plain = userText(editInput());
    expect(userText(editInput(null))).toBe(plain);
    expect(plain).toContain("LOUD marks a spike over the audio baseline):");
    expect(plain).not.toContain("IMPACT");
    expect(plain).toContain("[1.0 -> 3.0] what was that");
  });

  test("the edit prompt lists impacts and quiet stretches with clip-relative times", () => {
    const text = userText(editInput(events));
    expect(text).toContain("IMPACT marks a low-frequency thud");
    expect(text).toContain("[1.0 -> 3.0] what was that (IMPACT)");
    expect(text).toContain("[17.0 -> 17.0] (no speech, IMPACT)");
    expect(text).toContain("[6.0 -> 16.0] (quiet)");
  });
});

describe("analysis of a synthetic source", () => {
  let dir: string;
  let source: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "gclip-analyze-test-"));
    source = join(dir, "source.mp4");
    // 12 s, 320x180. Picture: still green for 6 s, then a hard cut to a moving pattern.
    // Sound: silence, a 60 Hz thud at the cut (6.0-6.15 s), a 440 Hz tone 6.5-8 s, silence 8-11 s, a tone 11-12 s.
    const sound =
      "aevalsrc=0.9*sin(2*PI*60*t)*between(t\\,6\\,6.15)+0.3*sin(2*PI*440*t)*between(t\\,6.5\\,8)+0.3*sin(2*PI*440*t)*between(t\\,11\\,12):s=44100:d=12";
    await run(BIN.ffmpeg, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=320x180:r=30:d=6",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=320x180:r=30:d=6",
      "-f",
      "lavfi",
      "-i",
      sound,
      "-filter_complex",
      "[0:v][1:v]concat=n=2:v=1:a=0[v]",
      "-map",
      "[v]",
      "-map",
      "2:a",
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      "-c:a",
      "aac",
      source,
    ]);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("finds the quiet stretches, the frozen picture and the thud on the cut", async () => {
    const progress: number[] = [];
    const events = await analyzeEvents(source, 12, (value) => progress.push(value));

    expect(events.impacts.length).toBeGreaterThanOrEqual(1);
    const nearCut = events.impacts.filter((impact) => Math.abs(impact.time - 6.1) <= 0.4);
    expect(nearCut).toHaveLength(1);
    expect(nearCut[0]!.strength).toBeGreaterThan(0.3);

    const longQuiet = events.quiet.filter((range) => range.end - range.start >= 2);
    expect(longQuiet).toHaveLength(2);
    expect(longQuiet[0]!.start).toBeLessThan(0.6);
    expect(longQuiet[0]!.end).toBeGreaterThan(5.8);
    expect(longQuiet[0]!.end).toBeLessThan(6.6);
    expect(longQuiet[1]!.start).toBeGreaterThan(7.8);
    expect(longQuiet[1]!.start).toBeLessThan(8.6);
    expect(longQuiet[1]!.end).toBeGreaterThan(10.6);
    expect(longQuiet[1]!.end).toBeLessThan(11.2);

    expect(events.frozen).toHaveLength(1);
    expect(events.frozen[0]!.start).toBeLessThan(0.6);
    expect(events.frozen[0]!.end).toBeGreaterThan(5.5);
    expect(events.frozen[0]!.end).toBeLessThan(6.4);

    expect(progress.at(-1)).toBe(1);
  }, 60_000);

  test("a source without audio yields a picture-only analysis", async () => {
    const silent = join(dir, "silent.mp4");
    await run(BIN.ffmpeg, ["-v", "error", "-y", "-i", source, "-an", "-c:v", "copy", silent]);
    const events = await analyzeEvents(silent, 12);
    expect(events.impacts).toEqual([]);
    expect(events.quiet).toEqual([]);
    expect(events.frozen).toHaveLength(1);
  }, 60_000);

  test("a pre-aborted signal rejects before running ffmpeg", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const error = await analyzeEvents(source, 12, undefined, controller.signal).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("stop");
  });

  const pathsFor = (events: string, src: string): ProjectPaths => ({
    dir,
    json: join(dir, "project.json"),
    source: src,
    audio: join(dir, "audio.wav"),
    transcript: join(dir, "transcript.json"),
    loudness: join(dir, "loudness.json"),
    events,
    speakers: join(dir, "speakers.json"),
    clipsDir: join(dir, "clips"),
  });

  test("loadOrAnalyzeEvents reads a valid events.json without touching the source", async () => {
    const stored: SourceEvents = { impacts: [{ time: 1, strength: 0.5 }], quiet: [], frozen: [{ start: 1, end: 2 }] };
    const file = join(dir, "valid-events.json");
    await Bun.write(file, JSON.stringify(stored));
    expect(await loadOrAnalyzeEvents(pathsFor(file, join(dir, "missing.mp4")), 12)).toEqual(stored);
  });

  test("loadOrAnalyzeEvents analyzes and writes events.json when it is missing or malformed", async () => {
    const missing = join(dir, "new-events.json");
    const fresh = await loadOrAnalyzeEvents(pathsFor(missing, source), 12);
    expect(fresh.frozen).toHaveLength(1);
    expect(await Bun.file(missing).json()).toEqual(fresh);

    const broken = join(dir, "broken-events.json");
    await Bun.write(broken, JSON.stringify({ impacts: [{ time: "x" }], quiet: [], frozen: [] }));
    const again = await loadOrAnalyzeEvents(pathsFor(broken, source), 12);
    expect(again).toEqual(fresh);
    expect(await Bun.file(broken).json()).toEqual(fresh);

    const garbage = join(dir, "garbage-events.json");
    await Bun.write(garbage, "{nope");
    expect(await loadOrAnalyzeEvents(pathsFor(garbage, source), 12)).toEqual(fresh);
  }, 60_000);
});
