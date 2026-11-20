import { describe, expect, test } from "bun:test";

import { audioEventsFromSegments, audioEventsOf, cleanAudioEvents, normalizeAudioLabel } from "../src/core/audiotags";
import type { Segment, Transcript } from "../src/shared/types";

const note = (start: number, end: number, text: string): Segment => ({
  start,
  end,
  text,
  words: [],
});
const spoken = (start: number, text: string): Segment => {
  const words = text.split(" ").map((word, index) => ({
    text: word,
    start: start + index * 0.4,
    end: start + index * 0.4 + 0.3,
  }));
  return { start, end: words.at(-1)!.end, text, words };
};

describe("normalizeAudioLabel", () => {
  test("strips brackets, lowercases and unifies variants", () => {
    expect(normalizeAudioLabel("(laughter)")).toBe("laughter");
    expect(normalizeAudioLabel("(Laughs)")).toBe("laughter");
    expect(normalizeAudioLabel("[laughing]")).toBe("laughter");
    expect(normalizeAudioLabel("*tertawa*")).toBe("laughter");
    expect(normalizeAudioLabel("(screams)")).toBe("screaming");
    expect(normalizeAudioLabel("[SCREAMING]")).toBe("screaming");
    expect(normalizeAudioLabel("*Gasp*")).toBe("gasp");
    expect(normalizeAudioLabel("(Applause)")).toBe("applause");
  });

  test("an unknown vendor word is kept, tidied", () => {
    expect(normalizeAudioLabel("( Footsteps )")).toBe("footsteps");
    expect(normalizeAudioLabel("(door  slam)")).toBe("door slam");
    expect(normalizeAudioLabel("laughs")).toBe("laughter");
    expect(normalizeAudioLabel("()")).toBe("");
  });
});

describe("cleanAudioEvents", () => {
  test("drops empty labels and bad times, clamps into the recording and sorts", () => {
    expect(
      cleanAudioEvents(
        [
          { start: 9, end: 10, label: "applause" },
          { start: 1, end: 1, label: "gasp" },
          { start: 2, end: 3, label: "" },
          { start: Number.NaN, end: 3, label: "laughter" },
          { start: 9.99, end: 30, label: "laughter" },
        ],
        10,
      ),
    ).toEqual([
      { start: 1, end: 1.05, label: "gasp" },
      { start: 9, end: 10, label: "applause" },
      { start: 9.95, end: 10, label: "laughter" },
    ]);
  });
});

describe("audioEventsFromSegments (whisper annotations)", () => {
  test("whole-segment annotations of known reaction sounds become events; music and misheard words do not", () => {
    const segments = [
      spoken(0, "no way"),
      note(3365.51, 3367.51, "*tertawa*"),
      note(4000, 4002, "*music*"),
      note(4010, 4012, "*Pengalaman*"),
      note(5000, 5001, "[LAUGHTER]"),
      note(6000, 6002, "(screaming) [applause]"),
      note(7000, 7001, "*Gasp*"),
    ];
    expect(audioEventsFromSegments(segments)).toEqual([
      { start: 3365.51, end: 3367.51, label: "laughter" },
      { start: 5000, end: 5001, label: "laughter" },
      { start: 6000, end: 6002, label: "screaming" },
      { start: 6000, end: 6002, label: "applause" },
      { start: 7000, end: 7001, label: "gasp" },
    ]);
  });

  test("an annotation word inside a sentence is an event with the word's times", () => {
    const sentence = spoken(10, "oh *Sigh* okay");
    expect(audioEventsFromSegments([sentence])).toEqual([
      {
        start: sentence.words[1]!.start,
        end: sentence.words[1]!.end,
        label: "sigh",
      },
    ]);
  });

  test("one or two equal annotations in a row merge; a derailed loop of 1 s repeats is dropped", () => {
    const loop = Array.from({ length: 19 }, (_, i) => note(3821 + i, 3822 + i, "*ketawa*"));
    const pair = [note(35725, 35726, "*ketawa*"), note(35726.5, 35727.5, "*ketawa*")];
    expect(audioEventsFromSegments([...loop, ...pair, note(35731, 35733, "*ketawa*")])).toEqual([
      { start: 35725, end: 35727.5, label: "laughter" },
      { start: 35731, end: 35733, label: "laughter" },
    ]);
  });

  test("equal annotations far apart are separate events", () => {
    expect(audioEventsFromSegments([note(10, 11, "*Sigh*"), note(20, 21, "*Sigh*")])).toHaveLength(2);
  });

  test("a single annotation spanning more than 8 s is a hallucinated span and is dropped", () => {
    expect(audioEventsFromSegments([note(8812.3, 8833.25, "*tertawa*"), note(100, 102, "*tertawa*")])).toEqual([
      { start: 100, end: 102, label: "laughter" },
    ]);
  });

  test("a transcript without annotations has no events", () => {
    expect(audioEventsFromSegments([spoken(0, "hello there"), spoken(5, "good game")])).toEqual([]);
  });
});

describe("audioEventsOf", () => {
  const segments = [spoken(0, "hello"), note(5, 6, "*tertawa*")];

  test("whisper transcript: derived from the annotations; the transcript is not changed", () => {
    const transcript: Transcript = {
      language: "id",
      model: "whisper",
      segments,
    };
    const before = JSON.stringify(transcript);
    expect(audioEventsOf(transcript)).toEqual([{ start: 5, end: 6, label: "laughter" }]);
    expect(JSON.stringify(transcript)).toBe(before);
    expect("audioEvents" in transcript).toBe(false);
  });

  test("a transcript's own audioEvents win over the annotations", () => {
    const transcript: Transcript = {
      language: "en",
      model: "scribe_v3",
      segments,
      audioEvents: [{ start: 1, end: 2, label: "applause" }],
    };
    expect(audioEventsOf(transcript)).toEqual([{ start: 1, end: 2, label: "applause" }]);
  });
});
