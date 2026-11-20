import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";

import { editMessages } from "../src/core/autoedit";
import { BIN, projectPaths } from "../src/core/config";
import { run } from "../src/core/exec";
import {
  findHighlights,
  formatTranscript,
  frameSpots,
  highlightMessages,
  llmPrompt,
  NO_MARKS,
  speakerSegments,
  transcriptMarks,
} from "../src/core/highlights";
import type { ChatPart } from "../src/core/llm";
import { labelSpeakersEarly, webcamNeedsDetection } from "../src/core/pipeline";
import { transcriptLines } from "../src/core/planner";
import { ADVANCED_HIGHLIGHT_GUIDANCE, DEFAULT_HIGHLIGHT_GUIDANCE } from "../src/core/prompts";
import { settingsPath, updateSettings } from "../src/core/settings";
import { createProject, getProject, updateProject } from "../src/core/store";
import type { LoudnessEnvelope, ProjectOptions, Segment, SourceEvents, Transcript, Word } from "../src/shared/types";

const options: ProjectOptions = {
  clipCount: 1,
  minDuration: 10,
  maxDuration: 40,
  language: "en",
} as ProjectOptions;

const word = (text: string, start: number, end: number, speaker?: Word["speaker"]): Word => ({
  text,
  start,
  end,
  ...(speaker ? { speaker } : {}),
});

const segment = (words: Word[]): Segment => ({
  start: words[0]!.start,
  end: words.at(-1)!.end,
  text: words.map((w) => w.text).join(" "),
  words,
});

const talk: Segment[] = [
  segment([
    word("oh", 10, 10.3, "streamer"),
    word("no", 10.4, 10.8, "streamer"),
    word("watch", 11, 11.4, "other"),
    word("out", 11.5, 11.9, "other"),
  ]),
  segment([word("ha", 30, 30.4, "streamer"), word("ha", 30.5, 30.9, "streamer")]),
];

const transcript = (extra: Partial<Transcript> = {}): Transcript => ({
  language: "en",
  model: "test",
  segments: talk,
  ...extra,
});

describe("formatTranscript with speakers", () => {
  const marks = { speakers: true, audioTags: [] };

  test("lines carry the speaker and a mixed segment is split by speaker", () => {
    expect(formatTranscript(transcript(), null, undefined, null, marks).split("\n")).toEqual([
      "[00:10.0 -> 00:10.8] streamer: oh no",
      "[00:11.0 -> 00:11.9] other: watch out",
      "[00:30.0 -> 00:30.9] streamer: ha ha",
    ]);
  });

  test("without marks the labels change nothing", () => {
    const labelled = formatTranscript(transcript(), null);
    const bare = formatTranscript(
      transcript({
        segments: talk.map((s) => ({ ...s, words: s.words.map(({ speaker: _speaker, ...rest }) => rest) })),
      }),
      null,
    );
    expect(labelled).toBe(bare);
    expect(labelled).not.toContain("streamer:");
    expect(formatTranscript(transcript(), null, undefined, null, NO_MARKS)).toBe(labelled);
  });

  test("the same line by two voices is not collapsed into one", () => {
    const echo: Segment[] = [
      segment([word("no", 1, 1.4, "streamer")]),
      segment([word("no", 2, 2.4, "other")]),
      segment([word("no", 3, 3.4, "other")]),
    ];
    const text = formatTranscript(transcript({ segments: echo }), null, undefined, null, marks);
    expect(text.split("\n")).toEqual([
      "[00:01.0 -> 00:01.4] streamer: no",
      "[00:02.0 -> 00:03.4] other: no (repeated 2x)",
    ]);
  });

  test("a word without a label joins the run before it; a segment without labels stays whole", () => {
    const pieces = speakerSegments(segment([word("a", 0, 1, "other"), word("b", 1, 2), word("c", 2, 3, "streamer")]));
    expect(pieces.map((p) => [p.speaker, p.text])).toEqual([
      ["other", "a b"],
      ["streamer", "c"],
    ]);
    const plain = segment([word("a", 0, 1), word("b", 1, 2)]);
    expect(speakerSegments(plain)).toEqual([plain]);
  });

  test("transcriptMarks: labels need the gate and a labelled word", () => {
    expect(transcriptMarks(transcript(), {})).toEqual({ speakers: false, audioTags: [] });
    expect(transcriptMarks(transcript(), { speakers: true }).speakers).toBe(true);
    const bare = transcript({ segments: [segment([word("a", 0, 1)])] });
    expect(transcriptMarks(bare, { speakers: true }).speakers).toBe(false);
  });
});

describe("formatTranscript with audio tags", () => {
  const audioEvents = [
    { start: 10.5, end: 11.5, label: "laughter" },
    { start: 20, end: 22, label: "screaming" },
  ];

  test("a sound inside a spoken line is noted on it; one in a gap gets its own line", () => {
    const marks = transcriptMarks(transcript({ audioEvents }), { audioTags: true });
    const lines = formatTranscript(transcript({ audioEvents }), null, undefined, null, marks).split("\n");
    expect(lines).toContain("[00:10.0 -> 00:11.9] oh no watch out (laughter)");
    expect(lines).toContain("[00:20.0 -> 00:22.0] (no speech, screaming)");
    expect(lines.filter((line) => line.includes("(no speech"))).toHaveLength(1);
  });

  test("the gate off shows nothing even when the transcript has audio events", () => {
    const off = transcriptMarks(transcript({ audioEvents }), {});
    expect(off.audioTags).toEqual([]);
    expect(formatTranscript(transcript({ audioEvents }), null, undefined, null, off)).toBe(
      formatTranscript(transcript(), null),
    );
  });

  test("with the gate on, whisper's own annotations become tags", () => {
    const annotated: Transcript = {
      language: "en",
      model: "w",
      segments: [{ start: 3, end: 5, text: "*laughs*", words: [] }, segment([word("hi", 20, 20.5)])],
    };
    const marks = transcriptMarks(annotated, { audioTags: true });
    expect(marks.audioTags.map((tag) => tag.label)).toEqual(["laughter"]);
  });

  test("planner and autoedit transcripts mark the same sounds", () => {
    const words = talk.flatMap((s) => s.words);
    const text = transcriptLines({ start: 0, end: 40, words, events: null, audioEvents });
    expect(text).toContain("[11.0 -> 11.9] other: watch out (laughter)");
    expect(text).toContain("[20.0 -> 22.0] (no speech, screaming)");
    expect(transcriptLines({ start: 0, end: 40, words, events: null })).not.toContain("laughter");

    const edit = editMessages(
      {
        start: 0,
        end: 40,
        title: "t",
        reason: "r",
        transcript: transcript(),
        loudness: null,
        library: [],
        focus: { face: { x: 0.5, y: 0.2 }, action: { x: 0.5, y: 0.7 }, centre: { x: 0.5, y: 0.5 } },
        speakers: true,
        audioEvents,
      },
      "g",
    )[1]!.content as string;
    expect(edit).toContain("[10.0 -> 10.8] streamer: oh no");
    expect(edit).toContain("[11.0 -> 11.9] other: watch out (laughter)");
    expect(edit).toContain("[20.0 -> 22.0] (no speech, screaming)");
    expect(edit).toContain('"streamer" is the person on the facecam');
  });

  test("autoedit without the Advanced inputs is the plain transcript", () => {
    const base = {
      start: 0,
      end: 40,
      title: "t",
      reason: "r",
      transcript: transcript(),
      loudness: null,
      library: [],
      focus: { face: { x: 0.5, y: 0.2 }, action: { x: 0.5, y: 0.7 }, centre: { x: 0.5, y: 0.5 } },
    };
    const text = editMessages(base, "g")[1]!.content as string;
    expect(text).toContain("[10.0 -> 11.9] oh no watch out");
    expect(text).not.toContain("streamer");
    expect(editMessages({ ...base, speakers: false, audioEvents: [] }, "g")).toEqual(editMessages(base, "g"));
  });
});

describe("llmPrompt", () => {
  const chunk = { text: "[00:10.0 -> 00:11.0] hi", start: 10, end: 11 };
  const plain = llmPrompt("T", transcript(), options, chunk, 1);

  test("the explanation lines appear only with the marks", () => {
    expect(plain).not.toContain('"streamer:"');
    expect(plain).not.toContain("non-speech sounds");
    expect(llmPrompt("T", transcript(), options, chunk, 1, undefined, false, NO_MARKS)).toBe(plain);
    const speakers = llmPrompt("T", transcript(), options, chunk, 1, undefined, false, {
      speakers: true,
      audioTags: [],
    });
    expect(speakers).toContain('Lines may start with "streamer:"');
    expect(speakers).not.toContain("non-speech sounds");
    const tags = llmPrompt("T", transcript(), options, chunk, 1, undefined, false, {
      speakers: false,
      audioTags: [{ start: 1, end: 2, label: "laughter" }],
    });
    expect(tags).toContain("non-speech sounds");
    expect(tags).not.toContain('"streamer:"');
  });
});

describe("frames for the highlight AI", () => {
  const rms = Array.from({ length: 200 }, () => -40);
  // LOUD peaks: +20 dB at 50 s (index 100) and +12 dB at 51 s (too close to the first), +15 dB at 80 s.
  rms[100] = -20;
  rms[102] = -28;
  rms[160] = -25;
  const loudness: LoudnessEnvelope = { step: 0.5, rms };
  const events: SourceEvents = {
    impacts: [
      { time: 10, strength: 0.9 },
      { time: 11, strength: 0.4 },
      { time: 60, strength: 0.6 },
      { time: 200, strength: 1 },
    ],
    quiet: [],
    frozen: [],
  };

  test("strongest first, spaced apart, bounded by count, in time order", () => {
    const spots = frameSpots({ from: 0, to: 100 }, events, loudness, -40, 4);
    expect(spots.map((s) => [s.time, s.label])).toEqual([
      [10, "IMPACT"],
      [50, "LOUD +20dB"],
      [60, "IMPACT"],
      [80, "LOUD +15dB"],
    ]);
    expect(frameSpots({ from: 0, to: 100 }, events, loudness, -40, 2).map((s) => s.time)).toEqual([10, 60]);
    expect(frameSpots({ from: 0, to: 100 }, events, loudness, -40, 0)).toEqual([]);
  });

  test("only the chunk's own range, and nothing without marks", () => {
    expect(frameSpots({ from: 55, to: 70 }, events, loudness, -40, 6).map((s) => s.time)).toEqual([60]);
    expect(frameSpots({ from: 0, to: 100 }, null, null, null, 6)).toEqual([]);
  });

  test("messages: plain string without frames, labelled images with them", () => {
    expect(highlightMessages("PROMPT", [], false)[1]).toEqual({ role: "user", content: "PROMPT" });
    const [, user] = highlightMessages("PROMPT", [{ time: 3725.5, label: "IMPACT", path: "/tmp/f.jpg" }], true);
    const parts = user!.content as ChatPart[];
    expect(parts.map((part) => part.type)).toEqual(["text", "text", "text", "image"]);
    expect(parts[0]).toEqual({ type: "text", text: "PROMPT" });
    expect(parts[2]).toEqual({ type: "text", text: "Frame at 01:02:05.5 (IMPACT):" });
  });
});

describe("findHighlights messages", () => {
  const requests: string[] = [];
  let refuseImages = false;
  let server: Bun.Server<undefined>;
  let sourcePath = "";
  let projectId = "";
  const answer = JSON.stringify({ clips: [{ start: 8, end: 30, title: "Crash", reason: "r", score: 80 }] });
  const completion = (content: string) =>
    Response.json({
      id: "x",
      object: "chat.completion",
      created: 0,
      model: "mock",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  const loudness: LoudnessEnvelope = { step: 0.5, rms: Array.from({ length: 120 }, (_, i) => (i === 40 ? -20 : -40)) };
  const events: SourceEvents = {
    impacts: [
      { time: 10.5, strength: 0.9 },
      { time: 45, strength: 0.5 },
    ],
    quiet: [],
    frozen: [],
  };
  const input = (extra: Record<string, unknown> = {}) => ({
    transcript: transcript({ audioEvents: [{ start: 10.5, end: 11.5, label: "laughter" }] }),
    loudness,
    duration: 60,
    title: "Test video",
    options,
    ...extra,
  });

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const body = await req.text();
        requests.push(body);
        if (refuseImages && body.includes("image_url")) {
          return Response.json({ error: { message: "This model does not support image input" } }, { status: 400 });
        }
        return completion(answer);
      },
    });
    projectId = (await createProject("https://example.com/watch?v=hl-adv")).id;
    sourcePath = projectPaths(projectId).source;
    await mkdir(dirname(sourcePath), { recursive: true });
    await run(BIN.ffmpeg, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30:duration=60",
      "-pix_fmt",
      "yuv420p",
      sourcePath,
    ]);
    await updateSettings({
      aiMode: "openai",
      llmModel: "mock",
      llmBaseUrl: `http://127.0.0.1:${server.port}/v1`,
      llmApiKey: "test-key",
    });
  });

  afterAll(async () => {
    await server.stop(true);
    await rm(settingsPath(), { force: true });
  });

  const framesDirs = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("gclip-hl-"));
  const userText = (body: string) => JSON.stringify(JSON.parse(body).messages.at(-1));

  test("Advanced off: the request is the same with or without labels, tags and events in the transcript", async () => {
    requests.length = 0;
    await findHighlights(input());
    await findHighlights({
      ...input(),
      transcript: transcript({
        segments: talk.map((s) => ({ ...s, words: s.words.map(({ speaker: _speaker, ...rest }) => rest) })),
      }),
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toBe(requests[1]!);
    expect(requests[0]).not.toContain("streamer:");
    expect(requests[0]).not.toContain("laughter");
    expect(requests[0]).not.toContain("image_url");
    expect(requests[0]).not.toContain(ADVANCED_HIGHLIGHT_GUIDANCE.slice(0, 40));
    // And it is exactly the prompt the function builds without any Advanced input.
    const chunkText = formatTranscript(transcript(), loudness);
    const expected = llmPrompt(
      "Test video",
      transcript(),
      options,
      { text: chunkText, start: 10, end: 30.9 },
      1,
      DEFAULT_HIGHLIGHT_GUIDANCE,
      false,
    );
    expect(JSON.parse(requests[0]!).messages.at(-1).content).toBe(expected);
  });

  test("Advanced on: labels, tags, story guidance and bounded frames; the scratch dir is removed", async () => {
    const before = await framesDirs();
    requests.length = 0;
    await findHighlights(
      input({ events, speakerMarks: true, audioTags: true, storyGuidance: true, frameSource: sourcePath }),
    );
    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent).toContain("streamer: oh no");
    expect(sent).toContain("other: watch out");
    expect(sent).toContain("(laughter)");
    expect(sent).toContain("Story shape:");
    expect(sent).toContain(DEFAULT_HIGHLIGHT_GUIDANCE.slice(0, 60));
    // Three spots: two impacts and the LOUD peak at 20 s.
    expect(sent.match(/"type":"image_url"/g)).toHaveLength(3);
    expect(sent).toContain("Frame at 00:10.5 (IMPACT):");
    expect(sent).toContain("Frame at 00:20.0 (LOUD +20dB):");
    expect(await framesDirs()).toEqual(before);
  });

  test("an AI that refuses images is asked again once, text-only", async () => {
    refuseImages = true;
    requests.length = 0;
    try {
      const result = await findHighlights(
        input({ events, speakerMarks: true, audioTags: true, frameSource: sourcePath }),
      );
      expect(result.engine).toBe("llm");
      expect(requests).toHaveLength(2);
      expect(requests[0]).toContain("image_url");
      expect(requests[1]).not.toContain("image_url");
      expect(userText(requests[1]!)).toContain("streamer: oh no");
    } finally {
      refuseImages = false;
    }
  });
});

describe("speakers before highlights", () => {
  test("the facecam is detected unless the project keeps a manual or no-webcam choice", () => {
    const webcam = (source: "auto" | "manual" | "none") => ({ webcam: { rect: null, confidence: 0, source } });
    expect(webcamNeedsDetection(webcam("auto"), undefined)).toBe(true);
    expect(webcamNeedsDetection(webcam("auto"), "highlights")).toBe(true);
    expect(webcamNeedsDetection(webcam("manual"), "highlights")).toBe(false);
    expect(webcamNeedsDetection(webcam("none"), undefined)).toBe(false);
    expect(webcamNeedsDetection(webcam("manual"), "webcam")).toBe(true);
  });

  describe("labelSpeakersEarly", () => {
    let id = "";
    const turns = [
      { start: 10, end: 11, speaker: 0 },
      { start: 11, end: 12, speaker: 1 },
      { start: 30, end: 31, speaker: 0 },
    ];

    const setup = async (source: "auto" | "manual" | "none") => {
      id = (await createProject(`https://example.com/watch?v=early-${source}`)).id;
      const paths = projectPaths(id);
      await mkdir(dirname(paths.transcript), { recursive: true });
      await Bun.write(
        paths.transcript,
        JSON.stringify({
          ...transcript(),
          segments: talk.map((s) => ({ ...s, words: s.words.map(({ speaker: _s, ...w }) => w) })),
        }),
      );
      await Bun.write(paths.speakers, JSON.stringify({ engine: "local", turns }));
      const project = await updateProject(id, (p) => {
        p.source = {
          input: "x",
          videoId: null,
          title: "T",
          channel: "C",
          duration: 60,
          width: 320,
          height: 180,
          fps: 30,
        };
        p.webcam = { rect: source === "manual" ? { x: 1, y: 2, w: 3, h: 4 } : null, confidence: 1, source };
      });
      return { project, paths };
    };
    const calls: unknown[] = [];
    const detector = async (_video: string, _meta: unknown, onProgress?: (progress: number) => void) => {
      calls.push(1);
      onProgress?.(0.5);
      return { rect: { x: 5, y: 6, w: 7, h: 8 }, confidence: 0.9, source: "auto" as const };
    };
    const read = async (path: string) => (await Bun.file(path).json()) as Transcript;

    beforeAll(() => updateSettings({ advancedMode: true, advSpeakers: "local" }));
    afterAll(async () => {
      await rm(settingsPath(), { force: true });
    });

    test("auto webcam: it detects, labels the transcript and reports the stepper messages", async () => {
      const { project, paths } = await setup("auto");
      calls.length = 0;
      const messages: (string | undefined)[] = [];
      const early = await labelSpeakersEarly(
        project,
        paths,
        await read(paths.transcript),
        {},
        (_p, message) => messages.push(message),
        undefined,
        detector,
      );
      expect(calls).toHaveLength(1);
      expect(early?.detected?.rect).toEqual({ x: 5, y: 6, w: 7, h: 8 });
      expect(early?.message).toStartWith("webcam found (90%)");
      expect(messages).toContain("Finding the facecam");
      const labelled = await read(paths.transcript);
      expect(labelled.speakers?.count).toBe(2);
      expect(labelled.segments[0]!.words.some((w) => w.speaker !== undefined)).toBe(true);
    });

    test("a manual webcam is kept: no detection, labelled all the same", async () => {
      const { project, paths } = await setup("manual");
      calls.length = 0;
      const early = await labelSpeakersEarly(
        project,
        paths,
        await read(paths.transcript),
        {},
        () => {},
        undefined,
        detector,
      );
      expect(calls).toHaveLength(0);
      expect(early?.detected).toBeNull();
      expect(early?.message).toStartWith("kept manual rect");
      expect((await read(paths.transcript)).speakers).toBeDefined();
    });

    test("nothing happens when the transcript is labelled, speakers.json is missing, or the feature is off", async () => {
      const { project, paths } = await setup("auto");
      calls.length = 0;
      const labelled = {
        ...(await read(paths.transcript)),
        speakers: { engine: "local" as const, streamerBy: "talk-time" as const, count: 2 },
      };
      expect(await labelSpeakersEarly(project, paths, labelled, {}, () => {}, undefined, detector)).toBeNull();
      await rm(paths.speakers);
      expect(
        await labelSpeakersEarly(project, paths, await read(paths.transcript), {}, () => {}, undefined, detector),
      ).toBeNull();
      await Bun.write(paths.speakers, JSON.stringify({ engine: "local", turns }));
      await updateSettings({ advancedMode: false });
      try {
        expect(
          await labelSpeakersEarly(project, paths, await read(paths.transcript), {}, () => {}, undefined, detector),
        ).toBeNull();
        expect((await read(paths.transcript)).speakers).toBeUndefined();
        // `--advanced` forces the master switch for one run.
        expect(
          await labelSpeakersEarly(
            project,
            paths,
            await read(paths.transcript),
            { advanced: true },
            () => {},
            undefined,
            detector,
          ),
        ).not.toBeNull();
      } finally {
        await updateSettings({ advancedMode: true });
      }
      expect(calls).toHaveLength(1);
      expect((await getProject(id)).id).toBe(id);
    });
  });
});
