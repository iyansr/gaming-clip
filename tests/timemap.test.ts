import { describe, expect, test } from "bun:test";

import {
  buildMainTimeMap,
  buildTimeMap,
  hasRetiming,
  mapItems,
  mapWords,
  teaserInMain,
  type TimeMapClip,
} from "../src/shared/timemap";
import type { Beat, TimelineItem, Word } from "../src/shared/types";

const beat = (id: string, start: number, end: number): Beat => ({
  id,
  start,
  end,
  role: "build",
  feeling: "calm",
  treatment: "none",
});
const slowmo = (id: string, start: number, end: number, rate: number): TimelineItem => ({
  id,
  kind: "slowmo",
  start,
  end,
  rate,
});
const zoom = (id: string, start: number, end: number): TimelineItem => ({
  id,
  kind: "zoom",
  start,
  end,
  scale: 1.5,
  x: 0.5,
  y: 0.5,
  ease: "punch",
});

const clip = (over: Partial<TimeMapClip["timeline"]> = {}, start = 100, end = 120): TimeMapClip => ({
  start,
  end,
  timeline: { items: [], teaser: null, ...over },
});

describe("a plain clip", () => {
  const map = buildTimeMap(clip());

  test("output time is source time minus the clip start", () => {
    expect(map.duration).toBe(20);
    expect(map.segments).toEqual([{ srcStart: 100, srcEnd: 120, outStart: 0, rate: 1 }]);
    expect(map.toOutput(105)).toEqual([5]);
    expect(map.toOutput(99)).toEqual([]);
    expect(map.toSource(5)).toBe(105);
    expect(map.toSource(25)).toBeNull();
    expect(hasRetiming(clip())).toBe(false);
  });

  test("the last source moment maps to the end", () => {
    expect(map.toOutput(120)).toEqual([20]);
    expect(map.toSource(20)).toBe(120);
  });
});

describe("intro, outro and teaser", () => {
  const timeline = { teaser: { start: 108, end: 111 } };
  const map = buildTimeMap(clip(timeline), { introDuration: 2, outroDuration: 4 });

  test("the teaser is a copy in front of the clip, behind the intro", () => {
    expect(map.duration).toBe(2 + 3 + 20 + 4);
    expect(map.toOutput(109)).toEqual([3, 14]);
    expect(map.toOutput(102)).toEqual([7]);
    expect(map.toSource(3)).toBe(109);
    expect(map.toSource(1)).toBeNull();
    expect(map.toSource(26)).toBeNull();
  });

  test("teaserInMain is the plain offset without slowmo", () => {
    expect(teaserInMain(clip(timeline))).toEqual({ start: 8, length: 3 });
  });

  test("a teaser outside the clip is no teaser", () => {
    expect(buildTimeMap(clip({ teaser: { start: 130, end: 132 } })).segments).toHaveLength(1);
  });
});

describe("slowmo", () => {
  const timeline = { items: [slowmo("s", 105, 107, 0.5)] };
  const map = buildMainTimeMap(clip(timeline));

  test("splits the clip and lengthens the output", () => {
    expect(map.segments).toEqual([
      { srcStart: 100, srcEnd: 105, outStart: 0, rate: 1 },
      { srcStart: 105, srcEnd: 107, outStart: 5, rate: 0.5 },
      { srcStart: 107, srcEnd: 120, outStart: 9, rate: 1 },
    ]);
    expect(map.duration).toBe(22);
    expect(map.toOutput(106)).toEqual([7]);
    expect(map.toOutput(110)).toEqual([12]);
    expect(map.toSource(7)).toBe(106);
  });

  test("a boundary moment belongs to one segment only", () => {
    expect(map.toOutput(105)).toEqual([5]);
    expect(map.toOutput(107)).toEqual([9]);
  });

  test("a slowmo outside the clip changes nothing", () => {
    expect(hasRetiming(clip({ items: [slowmo("s", 130, 132, 0.5)] }))).toBe(false);
    expect(hasRetiming(clip(timeline))).toBe(true);
  });

  test("the teaser follows the stretched time", () => {
    const withTeaser = clip({ ...timeline, teaser: { start: 104, end: 108 } });
    // Source 104..108 plays 1 + 4 + 1 = 6 s in the clip pass, from output 4.
    expect(teaserInMain(withTeaser)).toEqual({ start: 4, length: 6 });
    expect(buildTimeMap(withTeaser).duration).toBe(6 + 22);
  });
});

describe("beats", () => {
  const beats = [beat("b1", 110, 114), beat("b2", 100, 108), beat("b3", 108, 110)];
  const timeline = { teaser: { start: 101, end: 103 }, beats };
  const map = buildTimeMap(clip(timeline), { introDuration: 1 });

  test("the output plays the beats in order, the teaser is ignored", () => {
    // b2 and b3 are neighbours in the source and in play order: one segment.
    expect(map.segments).toEqual([
      { srcStart: 110, srcEnd: 114, outStart: 1, rate: 1 },
      { srcStart: 100, srcEnd: 110, outStart: 5, rate: 1 },
    ]);
    expect(map.duration).toBe(1 + 14);
    expect(map.toOutput(112)).toEqual([3]);
    expect(map.toOutput(101)).toEqual([6]);
    expect(map.toOutput(116)).toEqual([]);
    expect(map.toSource(3)).toBe(112);
    expect(map.toSource(6)).toBe(101);
  });

  test("beats are clipped to the clip range", () => {
    const trimmed = buildMainTimeMap(clip({ beats }, 102, 112));
    expect(trimmed.segments.map((s) => [s.srcStart, s.srcEnd])).toEqual([
      [110, 112],
      [102, 110],
    ]);
  });

  test("slowmo cuts inside a beat", () => {
    const slowed = buildMainTimeMap(clip({ beats, items: [slowmo("s", 111, 112, 0.5)] }));
    expect(slowed.segments.map((s) => [s.srcStart, s.srcEnd, s.rate])).toEqual([
      [110, 111, 1],
      [111, 112, 0.5],
      [112, 114, 1],
      [100, 110, 1],
    ]);
    expect(slowed.duration).toBe(1 + 2 + 2 + 10);
  });
});

describe("mapItems", () => {
  const beats = [beat("b1", 110, 114), beat("b2", 100, 106)];
  const map = buildMainTimeMap(clip({ beats }));

  test("moves an item to where its source plays and cuts it to the played parts", () => {
    const mapped = mapItems([zoom("z", 112, 113), zoom("cut", 107, 109), zoom("half", 105, 111)], map);
    expect(mapped.map((item) => [item.id, item.start, item.end])).toEqual([
      ["z", 2, 3],
      // 105..111 spans both beats: 110..111 plays first (output 0..1), 105..106 at the end of the second (9..10).
      ["half", 0, 1],
      ["half~1", 9, 10],
    ]);
  });

  test("an item over two pieces becomes two items, the extra one with a suffixed id", () => {
    const [first, second] = mapItems([zoom("z", 105, 111)], map);
    expect(first).toMatchObject({ id: "z", start: 0, end: 1 });
    expect(second).toMatchObject({ id: "z~1", start: 9, end: 10 });
  });
});

describe("mapWords", () => {
  const word = (text: string, start: number, end: number): Word => ({ text, start, end, speaker: "streamer" });
  const map = buildMainTimeMap(
    clip({ beats: [beat("b1", 110, 114), beat("b2", 100, 104)], items: [slowmo("s", 111, 112, 0.5)] }),
  );

  test("words land where their sound plays, keep their speaker, and cut words vanish", () => {
    const mapped = mapWords(
      [word("a", 101, 102), word("cut", 105, 106), word("slow", 111, 111.5), word("b", 112.5, 113)],
      map,
    );
    expect(mapped.map((w) => [w.text, w.start, w.end, w.speaker])).toEqual([
      ["slow", 1, 2, "streamer"],
      ["b", 3.5, 4, "streamer"],
      ["a", 6, 7, "streamer"],
    ]);
  });

  test("a word across a cut stays whole in the segment that holds its middle", () => {
    const [mapped] = mapWords([word("edge", 109.8, 110.4)], map);
    expect(mapped!.text).toBe("edge");
    expect(mapped!.start).toBe(0);
    expect(mapped!.end).toBeCloseTo(0.4, 6);
  });
});
