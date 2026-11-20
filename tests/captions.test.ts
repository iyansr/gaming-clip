import { describe, expect, test } from "bun:test";

import { buildCues, CAPTION_STYLES, drawCaptions, type CaptionContext } from "../src/shared/captions";
import type { Word } from "../src/shared/types";

/** A canvas stand-in that records the fill colour of every filled text. */
function recorder(): { ctx: CaptionContext; fills: { text: string; fill: string }[] } {
  const fills: { text: string; fill: string }[] = [];
  const noop = () => {};
  const state: Record<string, unknown> = { fillStyle: "", strokeStyle: "" };
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop === "measureText") return (text: string) => ({ width: text.length * 10, actualBoundingBoxAscent: 20 });
      if (prop === "fillText") return (text: string) => fills.push({ text, fill: String(target.fillStyle) });
      return prop in target ? target[prop] : noop;
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CaptionContext;
  return { ctx, fills };
}

const frame = { width: 1080, height: 1920, centerY: 1400 };

describe("caption colour for other voices", () => {
  const words: Word[] = [
    { text: "hello", start: 1, end: 1.3, speaker: "streamer" },
    { text: "there", start: 1.3, end: 1.6, speaker: "other" },
    { text: "you", start: 1.6, end: 1.9 },
  ];

  test("every style has a second colour that differs from its own", () => {
    for (const style of CAPTION_STYLES) {
      expect(style.other.base.fill).not.toBe(style.base.fill);
      if (style.active) {
        expect(style.other.active.fill).toBeTruthy();
        // A style that tints the active word differently from the rest must keep the two voices apart too.
        expect(style.other.active.fill === style.active.paint.fill && !style.active.box).toBe(false);
      }
    }
  });

  test("buildCues carries the speaker of labelled words and nothing else", () => {
    const [cue] = buildCues(words, 0, 5, "clean");
    expect(cue!.words.map((w) => w.speaker)).toEqual(["streamer", "other", undefined]);
    const plain = buildCues(
      words.map(({ text, start, end }) => ({ text, start, end })),
      0,
      5,
      "clean",
    );
    for (const w of plain.flatMap((c) => c.words)) expect("speaker" in w).toBe(false);
  });

  test("a word of another voice is drawn in the second colour, the rest as before", () => {
    const style = CAPTION_STYLES.find((s) => s.id === "clean")!;
    const cues = buildCues(words, 0, 5, "clean");
    const { ctx, fills } = recorder();
    drawCaptions(ctx, cues, 1.7, "clean", frame);
    // A style with a shadow glow fills each word more than once; the colour per word is what matters.
    expect(Object.fromEntries(fills.map((f) => [f.text, f.fill]))).toEqual({
      hello: style.base.fill,
      there: style.other.base.fill,
      you: style.base.fill,
    });
  });

  test("an active word of another voice takes the second active colour", () => {
    const style = CAPTION_STYLES.find((s) => s.id === "pop")!;
    const cues = buildCues(words, 0, 5, "pop");
    const { ctx, fills } = recorder();
    drawCaptions(ctx, cues, 1.4, "pop", frame);
    const byText = Object.fromEntries(fills.map((f) => [f.text, f.fill]));
    expect(byText["HELLO"]).toBe(style.base.fill);
    expect(byText["THERE"]).toBe(style.other.active.fill);
    expect(byText["YOU"]).toBe(style.base.fill);
  });

  test("the box style paints the other voice's active box in its own colour", () => {
    const style = CAPTION_STYLES.find((s) => s.id === "box")!;
    const cues = buildCues(words, 0, 5, "box");
    const { ctx } = recorder();
    const boxColors: string[] = [];
    const watched = new Proxy(ctx as unknown as Record<string, unknown>, {
      get(target, prop: string) {
        if (prop === "fill") return () => boxColors.push(String(target.fillStyle));
        return target[prop];
      },
      set(target, prop: string, value) {
        target[prop] = value;
        return true;
      },
    }) as unknown as CaptionContext;
    drawCaptions(watched, cues, 1.4, "box", frame);
    expect(boxColors).toEqual([style.other.boxColor!]);
  });
});
