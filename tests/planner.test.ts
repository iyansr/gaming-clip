import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";

import { BIN, projectPaths } from "../src/core/config";
import { run } from "../src/core/exec";
import { addLibraryItem } from "../src/core/library";
import type { ChatPart } from "../src/core/llm";
import { addClip, parseTimeline } from "../src/core/pipeline";
import {
  avoidRanges,
  bannerRow,
  beatsFromAnswer,
  compileBeats,
  darkRanges,
  parseBrightness,
  PlanFormatError,
  planClip,
  planMessages,
  transcriptLines,
  type PlanInput,
  type PlannedBeat,
} from "../src/core/planner";
import { settingsPath, updateSettings } from "../src/core/settings";
import { createProject, getProject, updateProject, ValidationError } from "../src/core/store";
import {
  DEFAULT_CLIP_SETTINGS,
  EMPTY_TIMELINE,
  OUTPUT_SIZE,
  type Beat,
  type BeatTreatment,
  type Clip,
  type LibraryItem,
  type Word,
} from "../src/shared/types";

const sound = (mood: LibraryItem["mood"], name = "bed"): LibraryItem => ({
  file: `${"a".repeat(32)}.wav`,
  kind: "sound",
  name,
  duration: 30,
  width: null,
  height: null,
  addedAt: "",
  ...(mood ? { mood } : {}),
});

const input = (over: Partial<PlanInput> = {}): PlanInput => ({
  start: 100,
  end: 130,
  title: "Crash",
  reason: "big crash",
  words: [],
  language: "en",
  events: null,
  music: [sound("sad")],
  faults: [],
  previous: [],
  rules: "",
  ...over,
});

const word = (text: string, start: number, end: number, speaker?: Word["speaker"]): Word => ({
  text,
  start,
  end,
  ...(speaker ? { speaker } : {}),
});

const beat = (id: string, start: number, end: number, treatment: BeatTreatment = "none"): Beat => ({
  id,
  start,
  end,
  role: "build",
  feeling: "calm",
  treatment,
});

describe("beatsFromAnswer", () => {
  const answer = (beats: unknown[]) => ({ story: "A fall.", beats });

  test("beats move from clip time to source time and keep the model's order", () => {
    const { beats, story } = beatsFromAnswer(
      answer([
        { start: 20, end: 24, role: "cold_open", feeling: "shock", treatment: "rewind" },
        { start: 0, end: 18, role: "setup", feeling: "calm", treatment: "none" },
      ]),
      input(),
    );
    expect(story).toBe("A fall.");
    expect(beats.map((b) => [b.beat.id, b.beat.start, b.beat.end, b.beat.role, b.beat.treatment])).toEqual([
      ["b1", 120, 124, "cold_open", "rewind"],
      ["b2", 100, 118, "setup", "none"],
    ]);
  });

  test("ranges are clamped to the clip, short beats are dropped, and an overlap loses its later part", () => {
    const { beats } = beatsFromAnswer(
      answer([
        { start: -5, end: 10 },
        { start: 8, end: 20 },
        { start: 9, end: 10.1 },
        { start: 25, end: 99 },
        { start: "nope", end: 3 },
        "garbage",
      ]),
      input(),
    );
    expect(beats.map((b) => [b.beat.start, b.beat.end])).toEqual([
      [100, 110],
      [110, 120],
      [125, 130],
    ]);
  });

  test("unknown list values fall back, and music or banner without their data become none", () => {
    const { beats } = beatsFromAnswer(
      answer([
        { start: 0, end: 5, role: "hero", feeling: "joy", treatment: "explode" },
        { start: 5, end: 10, treatment: "music", music: "chase" },
        { start: 10, end: 15, treatment: "music", music: "sad" },
        { start: 15, end: 20, treatment: "banner", banner: "   " },
        { start: 20, end: 25, treatment: "banner", banner: "  OH  NO  ".padEnd(100, "!") },
      ]),
      input(),
    );
    expect(beats.map((b) => [b.beat.role, b.beat.feeling, b.beat.treatment])).toEqual([
      ["build", "calm", "none"],
      ["build", "calm", "none"],
      ["build", "calm", "music"],
      ["build", "calm", "none"],
      ["build", "calm", "banner"],
    ]);
    expect(beats[2]!.music).toBe("sad");
    expect(beats[4]!.banner!.length).toBe(40);
    expect(beats[4]!.banner!.startsWith("OH NO")).toBe(true);
  });

  test("at most twelve beats, and an answer without a usable beat is a format error", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ start: i, end: i + 1 }));
    expect(beatsFromAnswer(answer(many), input()).beats).toHaveLength(12);
    expect(() => beatsFromAnswer({ story: "x" }, input())).toThrow(PlanFormatError);
    expect(() => beatsFromAnswer(answer([{ start: 50, end: 60 }]), input())).toThrow(PlanFormatError);
  });
});

describe("compileBeats", () => {
  const planned = (beats: Beat[], extras: Record<string, Partial<PlannedBeat>> = {}): PlannedBeat[] =>
    beats.map((b) => ({ beat: b, music: null, banner: null, ...extras[b.id] }));
  const context = { impacts: [], musicFile: (mood: string) => (mood === "sad" ? "bed.wav" : null) };

  test("every treatment compiles to items the server accepts, inside their beat", () => {
    const treatments = [
      "none",
      "rewind",
      "shake",
      "punch_in",
      "push_in",
      "slowmo",
      "cold_grade",
      "warm_grade",
      "flash",
      "music",
      "banner",
    ] as const;
    const beats = treatments.map((t, i) => beat(`b${i + 1}`, 100 + i * 5, 104 + i * 5, t));
    const items = compileBeats(planned(beats, { b10: { music: "sad" }, b11: { banner: "oh no" } }), {
      ...context,
      musicFile: () => "bed.wav",
    });
    const parsed = parseTimeline({ items, teaser: null, beats });
    expect(parsed.items).toHaveLength(items.length);
    const kinds = items.map((item) => item.kind);
    expect(kinds).toContain("slowmo");
    expect(kinds).toContain("music");
    expect(kinds).toContain("overlay");
    expect(items.filter((item) => item.kind === "look").map((item) => (item.kind === "look" ? item.look : ""))).toEqual(
      expect.arrayContaining(["bw", "cold", "warm"]),
    );
    expect(items.find((item) => item.kind === "zoom" && item.ease === "slow")).toBeDefined();
    // Every item except the rewind transition (which sits in the NEXT beat) lies inside its own beat.
    for (const item of items) {
      const owner = beats.find((b) => item.id.startsWith(`${b.id}-`));
      expect(owner).toBeDefined();
      expect(item.start).toBeGreaterThanOrEqual(owner!.start - 1e-6);
      expect(item.end).toBeLessThanOrEqual(owner!.end + 1e-6);
    }
  });

  test("a whole-beat treatment on a beat longer than an item may be is cut to the item limit", () => {
    const beats = [
      beat("b1", 100, 190, "push_in"),
      beat("b2", 190, 260, "cold_grade"),
      beat("b3", 260, 330, "warm_grade"),
    ];
    const items = compileBeats(planned(beats), context);
    expect(items.map((item) => [item.start, item.end])).toEqual([
      [100, 160],
      [190, 250],
      [260, 320],
    ]);
    expect(() => parseTimeline({ items, teaser: null, beats })).not.toThrow();
  });

  test("rewind goes into the next beat in play order, and nowhere from the last beat", () => {
    const [first, second] = [beat("b1", 120, 124, "rewind"), beat("b2", 100, 118)];
    const items = compileBeats(planned([first, second]), context);
    expect(items.map((item) => [item.id, item.kind, item.start])).toEqual([
      ["b2-rewind-flash", "flash", 100],
      ["b2-rewind-look", "look", 100],
    ]);
    expect(compileBeats(planned([second, beat("b3", 130, 134, "rewind")]), context)).toEqual([]);
  });

  test("effects land just before the strongest impact in the beat", () => {
    const impacts = [
      { time: 102, strength: 0.4 },
      { time: 107, strength: 0.9 },
    ];
    const [shake] = compileBeats(planned([beat("b1", 100, 110, "shake")]), { ...context, impacts });
    expect(shake!.start).toBeCloseTo(107 - 0.6 * 0.25, 3);
    expect(shake!.end - shake!.start).toBeCloseTo(0.6, 3);
    // Without an impact the window ends the beat.
    const [late] = compileBeats(planned([beat("b1", 100, 110, "shake")]), context);
    expect(late!.end).toBeCloseTo(110, 3);
  });

  test("a music treatment without a library file adds nothing", () => {
    const items = compileBeats(planned([beat("b1", 100, 110, "music")], { b1: { music: "chase" } }), context);
    expect(items).toEqual([]);
  });
});

describe("transcriptLines and planMessages", () => {
  const words = [
    word("oh", 101, 101.3, "streamer"),
    word("no", 101.4, 101.8, "streamer"),
    word("watch", 103, 103.4, "other"),
    word("out", 103.5, 103.8, "other"),
    word("outside", 50, 51, "other"),
  ];

  test("lines carry clip-relative times and the speaker", () => {
    expect(transcriptLines({ start: 100, end: 130, words, events: null })).toBe(
      "[1.0 -> 1.8] streamer: oh no\n[3.0 -> 3.8] other: watch out",
    );
  });

  test("without speaker labels the lines have none, and impacts get lines of their own", () => {
    const events = { impacts: [{ time: 110, strength: 0.8 }], quiet: [{ start: 112, end: 118 }], frozen: [] };
    const text = transcriptLines({
      start: 100,
      end: 130,
      words: words.map((w) => ({ ...w, speaker: undefined })),
      events,
    });
    expect(text).toBe(
      "[1.0 -> 1.8] oh no\n[3.0 -> 3.8] watch out\n[10.0 -> 10.0] (no speech, IMPACT)\n[12.0 -> 18.0] (quiet)",
    );
  });

  test("the prompt is facts, then guidance, then rules, then the fixed format last", () => {
    const [system, user] = planMessages(input({ words, rules: "never cut a laugh" }), "MY GUIDANCE");
    expect(system!.role).toBe("system");
    const text = user!.content as string;
    const at = (needle: string) => text.indexOf(needle);
    expect(at("What is said in the clip")).toBeGreaterThan(-1);
    expect(at("MY GUIDANCE")).toBeGreaterThan(at("streamer: oh no"));
    expect(at("never cut a laugh")).toBeGreaterThan(at("MY GUIDANCE"));
    expect(at("Output format.")).toBeGreaterThan(at("never cut a laugh"));
    expect(text).toContain('"music":"sad"|null');
    expect(planMessages(input({ words }), "g")[1]!.content as string).not.toContain("Standing rules");
  });

  test("without music in the library the format forbids the music treatment", () => {
    const text = planMessages(input({ music: [] }), "g")[1]!.content as string;
    expect(text).toContain('never use the treatment "music"');
  });

  test("faults become fix-these lines with the previous plan", () => {
    const text = planMessages(
      input({
        faults: [
          { critic: "story", time: 4.2, detail: "the payoff comes too late" },
          { critic: "technical", time: null, detail: "too loud" },
        ],
        previous: [beat("b1", 110, 115, "slowmo")],
      }),
      "g",
    )[1]!.content as string;
    expect(text).toContain("- [story] at 4.2 s of the finished short: the payoff comes too late");
    expect(text).toContain("- [technical]: too loud");
    expect(text).toContain("- 10.0 -> 15.0: build, calm, slowmo");
  });

  test("frames become image parts between the facts and the guidance", () => {
    const [, user] = planMessages(input(), "GUIDE", [{ time: 3, label: "impact", path: "/tmp/f.jpg" }]);
    const parts = user!.content as ChatPart[];
    expect(parts.map((part) => part.type)).toEqual(["text", "text", "image", "text"]);
    const last = parts.at(-1)!;
    expect(last.type === "text" && last.text).toContain("GUIDE");
  });
});

describe("planClip", () => {
  let projectId = "";
  let clipId = "";
  let soundFile = "";
  const requests: { body: string }[] = [];
  let reply: (body: string) => Response = () => new Response("", { status: 500 });
  let server: Bun.Server<undefined>;

  const completion = (content: string) =>
    Response.json({
      id: "x",
      object: "chat.completion",
      created: 0,
      model: "mock",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });

  const goodAnswer = JSON.stringify({
    story: "A fall, then the story.",
    beats: [
      { start: 12, end: 15, role: "cold_open", feeling: "shock", treatment: "rewind", music: null, banner: null },
      { start: 0, end: 12, role: "setup", feeling: "regret", treatment: "music", music: "sad", banner: null },
      { start: 15, end: 20, role: "reaction", feeling: "doom", treatment: "slowmo", music: null, banner: null },
    ],
  });

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const body = await req.text();
        requests.push({ body });
        return reply(body);
      },
    });
    const created = await createProject("https://example.com/watch?v=plan");
    projectId = created.id;
    const paths = projectPaths(projectId);
    await mkdir(dirname(paths.source), { recursive: true });
    await run(BIN.ffmpeg, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30:duration=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=30",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      paths.source,
    ]);
    await Bun.write(
      paths.transcript,
      JSON.stringify({
        language: "en",
        model: "test",
        segments: [
          {
            start: 2,
            end: 4,
            text: "oh no",
            words: [word("oh", 2, 2.4, "streamer"), word("no", 2.5, 3, "streamer")],
          },
        ],
        speakers: { engine: "local", streamerBy: "talk-time", count: 2 },
      }),
    );
    await updateProject(projectId, (project) => {
      project.source = {
        input: "x",
        videoId: null,
        title: "T",
        channel: "C",
        duration: 30,
        width: 320,
        height: 180,
        fps: 30,
      };
      project.stages.download = { status: "done", progress: 1 };
    });
    clipId = (await addClip(projectId, 0, 20, "Crash")).clips[0]!.id;
    const wav = new Uint8Array(44 + 16_000);
    const view = new DataView(wav.buffer);
    const ascii = (offset: number, text: string) => {
      for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
    };
    ascii(0, "RIFF");
    view.setUint32(4, 36 + 16_000, true);
    ascii(8, "WAVE");
    ascii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true);
    view.setUint32(28, 16_000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, "data");
    view.setUint32(40, 16_000, true);
    soundFile = (await addLibraryItem(wav, "audio/wav", "sad bed", "sad")).file;
  });

  afterAll(async () => {
    await server.stop(true);
    await rm(settingsPath(), { force: true });
  });

  const enable = () =>
    updateSettings({
      advancedMode: true,
      advStoryPlan: true,
      aiMode: "openai",
      llmModel: "mock",
      llmBaseUrl: `http://127.0.0.1:${server.port}/v1`,
      llmApiKey: "test-key",
    });

  test("it refuses unless Advanced mode and the story plan are on", async () => {
    const error = await planClip(projectId, clipId).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain("story plan is off");
  });

  test("it sends frames and the speaker transcript, compiles the answer and saves beats plus items", async () => {
    await enable();
    await updateSettings({ advRules: "never cut a laugh" });
    requests.length = 0;
    reply = () => completion(goodAnswer);
    const { project, modelCalls } = await planClip(projectId, clipId);
    expect(modelCalls).toBe(1);
    expect(requests).toHaveLength(1);
    const sent = requests[0]!.body;
    expect(sent).toContain("image_url");
    expect(sent).toContain("streamer: oh no");
    expect(sent).toContain("never cut a laugh");
    expect(sent).toContain("sad bed");

    const clip = project.clips.find((candidate) => candidate.id === clipId)!;
    expect(clip.timeline.teaser).toBeNull();
    expect(clip.timeline.beats!.map((b) => [b.id, b.start, b.end, b.treatment])).toEqual([
      ["b1", 12, 15, "rewind"],
      ["b2", 0, 12, "music"],
      ["b3", 15, 20, "slowmo"],
    ]);
    expect(clip.timeline.items.map((item) => item.kind).sort()).toEqual(["flash", "look", "music", "slowmo"]);
    expect(clip.timeline.items.find((item) => item.kind === "music")).toMatchObject({ file: soundFile });
    expect((await getProject(projectId)).clips[0]!.render).toEqual({ status: "idle", progress: 0 });
  });

  test("a model that refuses images gets the same question without them", async () => {
    await enable();
    requests.length = 0;
    reply = (body) =>
      body.includes("image_url")
        ? new Response(JSON.stringify({ error: { message: "this model does not support image input" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          })
        : completion(goodAnswer);
    const { modelCalls } = await planClip(projectId, clipId);
    expect(modelCalls).toBe(2);
    expect(requests.at(-1)!.body).not.toContain("image_url");
  });

  test("a broken answer is asked again; two broken answers fail with a clear error", async () => {
    await enable();
    let calls = 0;
    reply = () => completion(++calls === 1 ? '{"story":"x","beats":[]}' : goodAnswer);
    expect((await planClip(projectId, clipId)).modelCalls).toBe(2);
    reply = () => completion("not json at all");
    const error = await planClip(projectId, clipId).catch((e: unknown) => e);
    expect((error as Error).message).toContain("did not return a usable story plan");
  });

  test("review faults go into the prompt", async () => {
    await enable();
    requests.length = 0;
    reply = () => completion(goodAnswer);
    await planClip(projectId, clipId, { faults: [{ critic: "story", time: 2, detail: "payoff buried" }] });
    expect(requests[0]!.body).toContain("payoff buried");
    expect(requests[0]!.body).toContain("previous plan");
  });
});

describe("beat guards", () => {
  const answer = (beats: unknown[]) => ({ story: "x", beats });
  // "oh my god" (clip 2.0-3.0), a clear pause, then "no way" (clip 4.0-4.6): source = clip + 100.
  const words = [
    word("oh", 102, 102.4),
    word("my", 102.5, 102.8),
    word("god.", 102.9, 103),
    word("no", 104, 104.3),
    word("way", 104.35, 104.6),
  ];

  test("an edge inside a word moves to the nearest gap, a start before the word and an end after it", () => {
    const { beats } = beatsFromAnswer(answer([{ start: 2.45, end: 4.45 }]), input({ words }));
    // 102.45 is between "oh" and "my" (a mid-sentence gap, not a boundary): the nearest boundary is before "oh".
    expect(beats[0]!.beat.start).toBeCloseTo(101.88, 2);
    // 104.45 is inside "way": the nearest boundary is after "way" (trailing gap).
    expect(beats[0]!.beat.end).toBeCloseTo(104.72, 2);
  });

  test("an edge already in a gap or with no gap near stays where it is", () => {
    const keep = beatsFromAnswer(answer([{ start: 1, end: 3.5 }]), input({ words })).beats[0]!.beat;
    expect([keep.start, keep.end]).toEqual([101, 103.5]);
    const far = [word("a", 100, 100.2), word("b", 100.25, 108), word("c", 108.05, 109)];
    const edge = beatsFromAnswer(answer([{ start: 0.1, end: 5 }]), input({ words: far })).beats[0]!.beat;
    expect(edge.start).toBe(100.1);
    expect(edge.end).toBe(105);
  });

  test("a sentence end between close words is a place to cut, a plain word gap is not", () => {
    const text = [word("stop.", 101, 101.5), word("now", 101.55, 102), word("please", 102.05, 102.5)];
    const cut = beatsFromAnswer(answer([{ start: 1.52, end: 8 }]), input({ words: text })).beats[0]!.beat;
    expect(cut.start).toBe(101.52);
    const mid = beatsFromAnswer(answer([{ start: 2.02, end: 8 }]), input({ words: text })).beats[0]!.beat;
    expect(mid.start).toBeLessThan(101.6);
  });

  test("a snap that would run into an earlier beat is not made", () => {
    const { beats } = beatsFromAnswer(
      answer([
        { start: 4.5, end: 8 },
        { start: 0, end: 4.45 },
      ]),
      input({ words }),
    );
    expect(beats[0]!.beat.start).toBe(104.5);
    // 104.45 is inside "way"; the clean gap after it (104.72) lies inside the first beat, so the end stays.
    expect(beats[1]!.beat.end).toBe(104.45);
  });

  test("an end inside a frozen or black stretch moves back to where it starts", () => {
    const avoid = [{ start: 118, end: 126, kind: "frozen" as const }];
    const { beats } = beatsFromAnswer(answer([{ start: 10, end: 22 }]), input({ avoid }));
    expect(beats[0]!.beat.end).toBe(118);
    const ok = beatsFromAnswer(answer([{ start: 10, end: 17 }]), input({ avoid })).beats[0]!.beat;
    expect(ok.end).toBe(117);
    // The trim keeps the beat at least as long as a beat may be: here it would not, so the end stays.
    const short = beatsFromAnswer(answer([{ start: 18.1, end: 22 }]), input({ avoid })).beats[0]!.beat;
    expect(short.end).toBe(122);
  });

  test("the prompt lists the stretches in clip seconds", () => {
    const text = planMessages(input({ avoid: [{ start: 118, end: 126, kind: "black" }] }), "g")[1]!.content as string;
    expect(text).toContain("- 18.0 -> 26.0: black");
    expect(text).toContain("end the short on the payoff or the streamer's face");
    expect(planMessages(input(), "g")[1]!.content as string).not.toContain("frozen or black");
  });
});

describe("avoidRanges", () => {
  const settings = { ...DEFAULT_CLIP_SETTINGS };
  const clip = (over: Partial<Clip> = {}) => ({
    start: 100,
    end: 130,
    settings,
    render: { status: "done" as const, progress: 1, renderedAt: "R1" },
    timeline: structuredClone(EMPTY_TIMELINE),
    ...over,
  });
  const frozenEvents = {
    impacts: [],
    quiet: [],
    frozen: [
      { start: 95, end: 103 },
      { start: 140, end: 150 },
    ],
  };

  test("frozen ranges of the events, cut to the clip", () => {
    expect(avoidRanges(clip(), frozenEvents, [], [])).toEqual([{ start: 100, end: 103, kind: "frozen" }]);
    expect(avoidRanges(clip(), null, [], [])).toEqual([]);
  });

  test("black faults of the review are mapped from output time back through the beats", () => {
    // Beats play 120-125 first, then 100-110: output 6.0 s is 1 s into the second beat = source 101.
    const timeline = { ...structuredClone(EMPTY_TIMELINE), beats: [beat("b1", 120, 125), beat("b2", 100, 110)] };
    const qa = {
      passed: false,
      faults: [
        { check: "black" as const, time: 6, detail: "black picture for 0.50 s at 6.00 s" },
        { check: "flash" as const, time: 1, detail: "flash" },
        { check: "frozen" as const, time: 2, detail: "picture frozen for 1.20 s at 2.00 s" },
      ],
      loudness: null,
      truePeak: null,
      checkedAt: "",
      renderedAt: "R1",
    };
    const faults = [{ critic: "qa" as const, time: 6, detail: "black" }];
    expect(avoidRanges(clip({ timeline, qa }), null, faults, [])).toEqual([
      { start: 101, end: 101.5, kind: "black" },
      { start: 122, end: 123.2, kind: "frozen" },
    ]);
    // Without faults from a review, or with a QA record of another render, the measurements are not used.
    expect(avoidRanges(clip({ timeline, qa }), null, [], [])).toEqual([]);
    expect(avoidRanges(clip({ timeline, qa: { ...qa, renderedAt: "R0" } }), null, faults, [])).toEqual([]);
  });

  test("an intro shifts output time", () => {
    const intro = { ...sound(undefined), kind: "video" as const, duration: 2 };
    const qa = {
      passed: false,
      faults: [{ check: "black" as const, time: 5, detail: "black picture for 1.00 s at 5.00 s" }],
      loudness: null,
      truePeak: null,
      checkedAt: "",
      renderedAt: "R1",
    };
    const withIntro = clip({ qa, settings: { ...settings, intro: intro.file } });
    const faults = [{ critic: "qa" as const, time: 5, detail: "black" }];
    expect(avoidRanges(withIntro, null, faults, [intro])).toEqual([{ start: 103, end: 104, kind: "black" }]);
  });
});

describe("banner placement", () => {
  const H = OUTPUT_SIZE.height;
  // The banner is 110 px tall; a caption block is at most 460 px tall around captionY.
  const clear = (row: number, captionY: number, cam: { from: number; to: number } | null) => {
    const banner = { from: row - 55, to: row + 55 };
    const bands = [{ from: captionY * H - 230, to: captionY * H + 230 }, ...(cam ? [cam] : [])];
    return bands.every((band) => banner.to <= band.from || banner.from >= band.to);
  };

  test("the row is the middle of the largest band the captions and the facecam panel leave free", () => {
    // Captions low (0.82 -> 1574 +-230) and a facecam panel on top (0-700): the game panel between them.
    expect(bannerRow(0.82, { from: 0, to: 700 })).toBeCloseTo((700 + 0.82 * H - 230) / 2, 1);
    // Captions high, no panel: the larger band is below them.
    expect(bannerRow(0.3)).toBeCloseTo((0.3 * H + 230 + H) / 2, 1);
  });

  test("it never overlaps the captions or the panel while a band is tall enough", () => {
    for (const cam of [null, { from: 0, to: 700 }, { from: 0, to: 500 }]) {
      for (let y = 0.05; y <= 0.95; y += 0.05) {
        expect(clear(bannerRow(y, cam), y, cam)).toBe(true);
      }
    }
  });

  test("with no band tall enough it falls back to the row farther from the captions", () => {
    expect(bannerRow(0.7, { from: 0, to: 1850 })).toBe(420);
    expect(bannerRow(0.2, { from: 0, to: 1850 })).toBe(1500);
  });

  test("compileBeats puts the banner clear of the clip's captions and facecam panel", () => {
    const planned = [{ beat: beat("b1", 100, 110, "banner"), music: null, banner: "OH NO" }];
    const rowOf = (extra: { captionY?: number; camBand?: { from: number; to: number } | null }) => {
      const item = compileBeats(planned, { impacts: [], musicFile: () => null, ...extra })[0]!;
      return item.kind === "overlay" && item.element.kind === "text" ? item.element.y : -1;
    };
    const camBand = { from: 0, to: 700 };
    expect(clear(rowOf({ captionY: 0.82, camBand }), 0.82, camBand)).toBe(true);
    expect(clear(rowOf({ captionY: 0.7, camBand }), 0.7, camBand)).toBe(true);
    expect(rowOf({})).toBe(bannerRow(0.7));
  });
});

describe("dark stretches", () => {
  const at = (from: number, yavgs: number[]) => yavgs.map((yavg, i) => ({ time: from + i * 0.2, yavg }));

  test("signalstats metadata becomes samples at source time", () => {
    const text =
      "frame:0    pts:0       pts_time:0\nlavfi.signalstats.YAVG=25.8763\nframe:1    pts:1       pts_time:0.2\nlavfi.signalstats.YAVG=44.5\n";
    expect(parseBrightness(text, 441)).toEqual([
      { time: 441, yavg: 25.8763 },
      { time: 441.2, yavg: 44.5 },
    ]);
  });

  test("a run of samples that are dark and well under the clip's median is a stretch", () => {
    const samples = at(436, [48, 48, 25, 25, 25, 25, 22, 48, 48, 48, 48, 48]);
    expect(darkRanges(samples)).toEqual([{ start: 436.4, end: 437.4, kind: "dark" }]);
  });

  test("too short, not dark enough, or dark all along: no stretch", () => {
    expect(darkRanges(at(0, [48, 25, 25, 48, 48, 48]))).toEqual([]);
    expect(darkRanges(at(0, [48, 40, 40, 40, 40, 48]))).toEqual([]);
    expect(
      darkRanges(
        at(
          0,
          Array.from({ length: 20 }, () => 25),
        ),
      ),
    ).toEqual([]);
    expect(darkRanges([])).toEqual([]);
  });

  test("a beat that opens on a dark stretch opens where it ends; one that ends in it ends where it starts", () => {
    const avoid = [{ start: 110, end: 113.1, kind: "dark" as const }];
    const opened = beatsFromAnswer({ story: "x", beats: [{ start: 10, end: 20 }] }, input({ avoid })).beats[0]!.beat;
    expect([opened.start, opened.end]).toEqual([113.1, 120]);
    const closed = beatsFromAnswer({ story: "x", beats: [{ start: 2, end: 12 }] }, input({ avoid })).beats[0]!.beat;
    expect([closed.start, closed.end]).toEqual([102, 110]);
    // Frozen stretches only guard the end, and a beat wholly inside a dark stretch is left alone.
    const frozen = [{ start: 110, end: 113.1, kind: "frozen" as const }];
    expect(
      beatsFromAnswer({ story: "x", beats: [{ start: 10, end: 20 }] }, input({ avoid: frozen })).beats[0]!.beat.start,
    ).toBe(110);
    expect(
      beatsFromAnswer({ story: "x", beats: [{ start: 10.5, end: 12.5 }] }, input({ avoid })).beats[0]!.beat.start,
    ).toBe(110.5);
    // The start only moves when the beat keeps a beat's minimum length.
    expect(
      beatsFromAnswer({ story: "x", beats: [{ start: 10, end: 13.2 }] }, input({ avoid })).beats[0]!.beat.start,
    ).toBe(110);
  });

  test("avoidRanges adds the measured dark stretches, clipped to the clip", () => {
    const dark = [{ start: 98, end: 101, kind: "dark" as const }];
    const found = avoidRanges(
      {
        start: 100,
        end: 130,
        settings: DEFAULT_CLIP_SETTINGS,
        render: { status: "idle", progress: 0 },
        timeline: structuredClone(EMPTY_TIMELINE),
      },
      null,
      [],
      [],
      dark,
    );
    expect(found).toEqual([{ start: 100, end: 101, kind: "dark" }]);
  });
});
