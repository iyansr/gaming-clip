import { beforeAll, describe, expect, test } from "bun:test";

import { addLibraryItem } from "../src/core/library";
import { addClip, parseTimeline, patchClip } from "../src/core/pipeline";
import { createProject, getProject, updateProject, ValidationError } from "../src/core/store";
import { MAX_TIMELINE_ITEMS } from "../src/shared/effects";
import type { SourceMeta } from "../src/shared/types";

const source: SourceMeta = {
  input: "test.mp4",
  videoId: null,
  title: "Test",
  channel: "Test",
  duration: 600,
  width: 1280,
  height: 720,
  fps: 30,
};

const zoom = { id: "z1", kind: "zoom", start: 10, end: 12, scale: 1.6, x: 0.5, y: 0.4, ease: "punch" };
const timeline = (items: unknown[], teaser: unknown = null) => ({ items, teaser });

/** One second of 8 kHz mono 16-bit PCM: enough for ffprobe to report a duration. */
function wav(seconds = 1): Uint8Array {
  const rate = 8000;
  const samples = seconds * rate;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), true);
  }
  return bytes;
}

/** Rejects with the thrown error, so an assertion can inspect it without an unawaited matcher. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("Expected the promise to reject");
}

let projectId: string;
let clipId: string;

beforeAll(async () => {
  const created = await createProject("https://example.com/watch?v=test");
  projectId = created.id;
  await updateProject(projectId, (project) => {
    project.source = source;
    project.stages.download = { status: "done", progress: 1 };
  });
  const project = await addClip(projectId, 10, 40, "Test clip");
  clipId = project.clips[0]!.id;
});

describe("parseTimeline", () => {
  test("accepts valid items and defaults a missing teaser to null", () => {
    const parsed = parseTimeline(timeline([zoom, { id: "s1", kind: "shake", start: 12, end: 13, intensity: 0.6 }]));
    expect(parsed.items).toHaveLength(2);
    expect(parsed.teaser).toBeNull();
    expect(parsed.items[0]).toMatchObject({ id: "z1", kind: "zoom", scale: 1.6, ease: "punch" });
  });

  test("rejects an unknown kind with a path to the item", () => {
    expect(() => parseTimeline(timeline([{ ...zoom, kind: "boom" }]))).toThrow(ValidationError);
    expect(() => parseTimeline(timeline([{ ...zoom, kind: "boom" }]))).toThrow("timeline.items[0].kind must be one of");
  });

  test("rejects end <= start and out-of-range numbers", () => {
    expect(() => parseTimeline(timeline([{ ...zoom, end: 10 }]))).toThrow(
      "timeline.items[0].end must be after timeline.items[0].start",
    );
    expect(() => parseTimeline(timeline([{ ...zoom, start: 12, end: 10 }]))).toThrow("must be after");
    expect(() => parseTimeline(timeline([{ ...zoom, scale: 4 }]))).toThrow(
      "timeline.items[0].scale must be a number between 1.05 and 3",
    );
    expect(() => parseTimeline(timeline([{ ...zoom, scale: Number.NaN }]))).toThrow("timeline.items[0].scale");
    expect(() => parseTimeline(timeline([{ ...zoom, x: 1.2 }]))).toThrow("timeline.items[0].x");
    expect(() => parseTimeline(timeline([{ ...zoom, ease: "bounce" }]))).toThrow("timeline.items[0].ease");
    expect(() => parseTimeline(timeline([{ ...zoom, end: 10.05 }]))).toThrow("items must be 0.1-60s");
  });

  test("rejects unknown fields, bad lists and duplicate ids", () => {
    expect(() => parseTimeline(timeline([{ ...zoom, wobble: 3 }]))).toThrow('Unknown timeline.items[0] field "wobble"');
    expect(() => parseTimeline({ items: "nope" })).toThrow("timeline.items must be an array");
    expect(() =>
      parseTimeline(timeline(Array.from({ length: MAX_TIMELINE_ITEMS + 1 }, (_, i) => ({ ...zoom, id: `z${i}` })))),
    ).toThrow(`At most ${MAX_TIMELINE_ITEMS}`);
    expect(() => parseTimeline(timeline([zoom, { ...zoom, start: 13, end: 14 }]))).toThrow(
      'timeline.items[1].id "z1" is used twice',
    );
  });

  test("defaults a missing overTeaser to false and rejects a non-boolean", () => {
    const overlay = {
      id: "o1",
      kind: "overlay",
      start: 10,
      end: 12,
      animation: "pop",
      element: {
        id: "h0001",
        kind: "text",
        x: 540,
        y: 560,
        rotation: 0,
        opacity: 1,
        onThumbnail: false,
        text: "WAS THAT",
        font: "Anton",
        size: 110,
        color: "#ffffff",
        stroke: 12,
        strokeColor: "#000000",
      },
    };
    const item = parseTimeline(timeline([overlay])).items[0]!;
    expect(item).toMatchObject({ kind: "overlay", overTeaser: false });
    expect(parseTimeline(timeline([{ ...overlay, overTeaser: true }])).items[0]).toMatchObject({ overTeaser: true });
    expect(() => parseTimeline(timeline([{ ...overlay, overTeaser: "yes" }]))).toThrow(
      "timeline.items[0].overTeaser must be true or false",
    );
  });

  test("voice volume defaults to 1 and must be 0-2", () => {
    const voice = { id: "v", kind: "voice", start: 10, end: 11, preset: "earrape" };
    expect(parseTimeline(timeline([voice])).items[0]).toMatchObject({ volume: 1 });
    expect(parseTimeline(timeline([{ ...voice, volume: 0.4 }])).items[0]).toMatchObject({ volume: 0.4 });
    expect(() => parseTimeline(timeline([{ ...voice, volume: 3 }]))).toThrow("timeline.items[0].volume");
  });

  test("rejects a teaser without a positive length", () => {
    expect(() => parseTimeline(timeline([], { start: 5, end: 5 }))).toThrow(
      "timeline.teaser.end must be after timeline.teaser.start",
    );
    expect(() => parseTimeline(timeline([], { start: 5, end: 7, extra: 1 }))).toThrow(
      'Unknown timeline.teaser field "extra"',
    );
  });
});

describe("patchClip timeline", () => {
  test("rejects overlapping zooms and leaves the clip untouched", async () => {
    const overlapping = timeline([zoom, { ...zoom, id: "z2", start: 11, end: 13 }]);
    expect((await rejection(patchClip(projectId, clipId, { timeline: parseTimeline(overlapping) }))).message).toContain(
      "overlap",
    );
    const clip = (await getProject(projectId)).clips.find((candidate) => candidate.id === clipId)!;
    expect(clip.timeline.items).toEqual([]);
  });

  test("rejects a sound longer than its library file", async () => {
    const sound = await addLibraryItem(wav(), "audio/wav", "vine boom");
    const long = timeline([{ id: "s1", kind: "sound", start: 12, end: 14, file: sound.file, volume: 1 }]);
    expect((await rejection(patchClip(projectId, clipId, { timeline: parseTimeline(long) }))).message).toContain(
      "only 1.00s",
    );

    const short = timeline([{ id: "s1", kind: "sound", start: 12, end: 12.5, file: sound.file, volume: 1 }]);
    const patched = await patchClip(projectId, clipId, { timeline: parseTimeline(short) });
    expect(patched.clips[0]!.timeline.items).toHaveLength(1);
  });

  test("rejects a teaser outside the clip, and an intro that is not a video", async () => {
    expect(
      (await rejection(patchClip(projectId, clipId, { timeline: parseTimeline(timeline([], { start: 5, end: 7 })) })))
        .message,
    ).toContain("must lie inside the clip");
    const sound = await addLibraryItem(wav(), "audio/wav", "not a video");
    expect((await rejection(patchClip(projectId, clipId, { settings: { intro: sound.file } }))).message).toContain(
      "settings.intro",
    );
  });

  test("a timeline patch invalidates a done render but keeps the thumbnail", async () => {
    await updateProject(projectId, (project) => {
      const clip = project.clips.find((candidate) => candidate.id === clipId)!;
      clip.render = { status: "done", progress: 1, file: `${clipId}-test.mp4`, renderedAt: new Date().toISOString() };
      clip.thumbnail.file = `${clipId}-test.jpg`;
    });
    const project = await patchClip(projectId, clipId, {
      timeline: parseTimeline(timeline([{ ...zoom, start: 20, end: 21 }])),
    });
    const clip = project.clips.find((candidate) => candidate.id === clipId)!;
    expect(clip.render).toEqual({ status: "idle", progress: 0 });
    expect(clip.timeline.items).toHaveLength(1);
    expect(clip.thumbnail.file).toBe(`${clipId}-test.jpg`);
  });

  test("trimming drops a teaser that no longer fits instead of refusing the trim", async () => {
    const project = await patchClip(projectId, clipId, {
      timeline: parseTimeline(timeline([], { start: 12, end: 14 })),
    });
    expect(project.clips[0]!.timeline.teaser).toEqual({ start: 12, end: 14 });

    const trimmed = await patchClip(projectId, clipId, { start: 15 });
    const clip = trimmed.clips.find((candidate) => candidate.id === clipId)!;
    expect(clip.start).toBe(15);
    expect(clip.timeline.teaser).toBeNull();
  });
});

const beat = (id: string, start: number, end: number, over: Record<string, unknown> = {}) => ({
  id,
  start,
  end,
  role: "build",
  feeling: "calm",
  treatment: "none",
  ...over,
});
const withBeats = (beats: unknown, items: unknown[] = []) => ({ items, teaser: null, beats });

describe("parseTimeline: story items", () => {
  test("slow zoom, cold and warm looks, music and slowmo parse; bad values name their field", () => {
    const parsed = parseTimeline(
      timeline([
        { ...zoom, ease: "slow" },
        { id: "l1", kind: "look", start: 20, end: 22, look: "cold" },
        { id: "l2", kind: "look", start: 20, end: 22, look: "warm" },
        { id: "m1", kind: "music", start: 10, end: 40, file: "x.mp3", volume: 0.5 },
        { id: "sm", kind: "slowmo", start: 14, end: 15, rate: 0.5 },
      ]),
    );
    expect(parsed.items.map((item) => item.kind)).toEqual(["zoom", "look", "look", "music", "slowmo"]);
    expect(() => parseTimeline(timeline([{ id: "sm", kind: "slowmo", start: 14, end: 15, rate: 0.2 }]))).toThrow(
      "timeline.items[0].rate",
    );
    expect(() => parseTimeline(timeline([{ id: "sm", kind: "slowmo", start: 14, end: 15, rate: 1 }]))).toThrow(
      "timeline.items[0].rate",
    );
    expect(() => parseTimeline(timeline([{ id: "l", kind: "look", start: 1, end: 2, look: "sepia" }]))).toThrow(
      "timeline.items[0].look must be one of deepfry, bw, blur, cold, warm",
    );
    expect(() => parseTimeline(timeline([{ id: "m", kind: "music", start: 1, end: 2, file: "x.mp3" }]))).toThrow(
      "timeline.items[0].volume",
    );
  });

  test("music may be as long as a clip, every other item is capped at 60 s", () => {
    const music = { id: "m1", kind: "music", start: 0, end: 150, file: "x.mp3", volume: 1 };
    expect(parseTimeline(timeline([music])).items).toHaveLength(1);
    expect(() => parseTimeline(timeline([{ ...music, end: 181 }]))).toThrow("items must be 0.1-180s");
    expect(() => parseTimeline(timeline([{ ...zoom, end: 80 }]))).toThrow("items must be 0.1-60s");
  });
});

describe("parseTimeline: beats", () => {
  test("a timeline without beats has no beats key, with beats it keeps them in play order", () => {
    expect("beats" in parseTimeline(timeline([]))).toBe(false);
    expect("beats" in parseTimeline(withBeats([]))).toBe(false);
    const parsed = parseTimeline(withBeats([beat("b1", 30, 35), beat("b2", 10, 20)]));
    expect(parsed.beats!.map((b) => b.id)).toEqual(["b1", "b2"]);
  });

  test("closed lists, length, overlap, duplicate ids and unknown fields are rejected", () => {
    expect(() => parseTimeline(withBeats([beat("b1", 10, 12, { treatment: "explode" })]))).toThrow(
      "timeline.beats[0].treatment must be one of",
    );
    expect(() => parseTimeline(withBeats([beat("b1", 10, 12, { role: "hero" })]))).toThrow("timeline.beats[0].role");
    expect(() => parseTimeline(withBeats([beat("b1", 10, 12, { feeling: "joy" })]))).toThrow("feeling");
    expect(() => parseTimeline(withBeats([beat("b1", 10, 10.1)]))).toThrow("beats are at least 0.3s");
    expect(() => parseTimeline(withBeats([beat("b1", 12, 10)]))).toThrow("must be after");
    expect(() => parseTimeline(withBeats([beat("b1", 10, 14), beat("b2", 13, 16)]))).toThrow("Beats b1 and b2 overlap");
    expect(() => parseTimeline(withBeats([beat("b1", 10, 12), beat("b1", 20, 22)]))).toThrow("used twice");
    expect(() => parseTimeline(withBeats([{ ...beat("b1", 10, 12), wobble: 1 }]))).toThrow("Unknown timeline.beats[0]");
    expect(() => parseTimeline(withBeats("nope"))).toThrow("timeline.beats must be an array");
    const many = Array.from({ length: 13 }, (_, i) => beat(`b${i}`, i * 2, i * 2 + 1));
    expect(() => parseTimeline(withBeats(many))).toThrow("At most 12 beats");
  });
});

describe("patchClip: story items and beats", () => {
  test("beats must lie inside the clip, slowmo items must not overlap, music needs a library sound", async () => {
    const message = async (raw: unknown) =>
      (await rejection(patchClip(projectId, clipId, { timeline: parseTimeline(raw) }))).message;
    expect(await message(withBeats([beat("b1", 5, 15)]))).toContain("must lie inside the clip");
    const slow = (id: string, start: number, end: number) => ({ id, kind: "slowmo", start, end, rate: 0.5 });
    expect(await message(timeline([slow("a", 12, 14), slow("b", 13, 15)]))).toContain("Slowmo items a and b overlap");
    expect(
      await message(
        timeline([{ id: "m", kind: "music", start: 12, end: 20, file: "f".repeat(32) + ".wav", volume: 1 }]),
      ),
    ).toContain("is not a sound in the library");
  });

  test("a music item may be longer than its sound: it loops", async () => {
    const bed = await addLibraryItem(wav(), "audio/wav", "bed", "sad");
    expect(bed.mood).toBe("sad");
    const raw = timeline([{ id: "m", kind: "music", start: 12, end: 30, file: bed.file, volume: 0.6 }]);
    const patched = await patchClip(projectId, clipId, { timeline: parseTimeline(raw) });
    expect(patched.clips.find((c) => c.id === clipId)!.timeline.items).toHaveLength(1);
  });

  test("beats keep their slot on a timeline patch, change the render, and trimming clamps or drops them", async () => {
    await updateProjectRender();
    const beats = [beat("b1", 30, 38), beat("b2", 12, 20)];
    const patched = await patchClip(projectId, clipId, { timeline: parseTimeline(withBeats(beats)) });
    const clip = patched.clips.find((c) => c.id === clipId)!;
    expect(clip.render).toEqual({ status: "idle", progress: 0 });
    expect(clip.timeline.beats).toHaveLength(2);

    // Trim to 15..35: b1 loses its tail, b2 loses its head, neither is dropped.
    const trimmed = await patchClip(projectId, clipId, { start: 15, end: 35 });
    const after = trimmed.clips.find((c) => c.id === clipId)!;
    expect(after.timeline.beats!.map((b) => [b.id, b.start, b.end])).toEqual([
      ["b1", 30, 35],
      ["b2", 15, 20],
    ]);
    // Trim to 31..40: b2 is gone, b1 (30..35 after the first trim) keeps 31..35.
    const narrow = await patchClip(projectId, clipId, { start: 31, end: 40 });
    expect(narrow.clips.find((c) => c.id === clipId)!.timeline.beats!.map((b) => [b.id, b.start, b.end])).toEqual([
      ["b1", 31, 35],
    ]);
    // Nothing left: the beats key goes away.
    const gone = await patchClip(projectId, clipId, { start: 36, end: 40 });
    expect(gone.clips.find((c) => c.id === clipId)!.timeline.beats).toBeUndefined();
  });
});

async function updateProjectRender(): Promise<void> {
  await patchClip(projectId, clipId, { start: 10, end: 40, timeline: parseTimeline(timeline([])) });
  await updateProject(projectId, (project) => {
    const clip = project.clips.find((candidate) => candidate.id === clipId)!;
    clip.render = { status: "done", progress: 1, file: `${clipId}-b.mp4`, renderedAt: new Date().toISOString() };
    clip.review = { status: "passed", rounds: 1, modelCalls: 1, faults: [], reviewedAt: "", renderedAt: "" };
  });
}
