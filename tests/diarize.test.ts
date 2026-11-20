import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MODELS, SPEAKER_MODELS } from "../src/core/config";
import {
  assignSpeakers,
  diarizeAudio,
  diarizeLocal,
  mergeTurns,
  mergeVoices,
  resolveSpeakers,
  streamerByTalkTime,
  talkTime,
} from "../src/core/diarize";
import { speakerModelStatuses } from "../src/core/doctor";
import { mapElevenLabsResponse, transcribeWithElevenLabs } from "../src/core/elevenlabs";
import { mouthWindows, sampleMouth, streamerByMouth, type MouthSample } from "../src/core/mouth";
import { settingsPath, updateSettings } from "../src/core/settings";
import type { Transcript, Word } from "../src/shared/types";

const word = (text: string, start: number, end: number): Word => ({ text, start, end });

/** The message a promise rejects with, or "resolved". */
const failure = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

afterEach(async () => {
  delete Bun.env.GCLIP_ELEVENLABS_URL;
  await rm(settingsPath(), { force: true });
});

describe("assignSpeakers", () => {
  const turns = [
    { start: 0, end: 4, speaker: 0 },
    { start: 4, end: 8, speaker: 1 },
  ];

  test("a word takes the turn it overlaps most", () => {
    const labels = assignSpeakers([word("a", 1, 2), word("b", 3.6, 4.5), word("c", 3.9, 4.1), word("d", 6, 7)], turns);
    // "b" is 0.4 s in turn 0 and 0.5 s in turn 1; "c" is split evenly, so the earlier turn that comes first wins.
    expect(labels).toEqual([0, 1, 0, 1]);
  });

  test("a word in a gap takes a turn within 0.3 s and stays unlabelled beyond it", () => {
    const gap = [
      { start: 0, end: 2, speaker: 0 },
      { start: 5, end: 7, speaker: 1 },
    ];
    expect(assignSpeakers([word("near", 2.1, 2.3), word("far", 3, 3.5), word("late", 4.8, 4.9)], gap)).toEqual([
      0,
      undefined,
      1,
    ]);
  });

  test("overlapping speech: the voice that covers more of the word wins", () => {
    const overlapped = [
      { start: 0, end: 10, speaker: 0 },
      { start: 4, end: 6, speaker: 1 },
    ];
    expect(assignSpeakers([word("x", 4.2, 5.8), word("y", 3.5, 4.5)], overlapped)).toEqual([1, 0]);
  });

  test("a long turn that started far back still reaches a late word", () => {
    const many = [
      { start: 0, end: 100, speaker: 0 },
      ...Array.from({ length: 50 }, (_, i) => ({ start: i, end: i + 0.5, speaker: 1 })),
    ];
    expect(assignSpeakers([word("w", 60, 60.4)], many)).toEqual([0]);
  });

  test("returns one entry per input word, in input order", () => {
    expect(assignSpeakers([word("b", 5, 6), word("a", 1, 2)], turns)).toEqual([1, 0]);
    expect(assignSpeakers([], turns)).toEqual([]);
    expect(assignSpeakers([word("a", 1, 2)], [])).toEqual([undefined]);
  });
});

describe("turns", () => {
  test("mergeTurns joins one voice's turns across short gaps only", () => {
    const merged = mergeTurns([
      { start: 5, end: 6, speaker: 1 },
      { start: 0, end: 2, speaker: 0 },
      { start: 2.3, end: 3, speaker: 0 },
      { start: 4, end: 4.5, speaker: 0 },
    ]);
    expect(merged).toEqual([
      { start: 0, end: 3, speaker: 0 },
      { start: 4, end: 4.5, speaker: 0 },
      { start: 5, end: 6, speaker: 1 },
    ]);
  });

  test("mergeVoices joins voices with alike embeddings, weighted, and leaves the rest", () => {
    const unit = (...v: number[]) => Float32Array.from(v);
    const voices = new Map([
      [0, { embedding: unit(1, 0, 0), weight: 10 }],
      [1, { embedding: unit(0.9, 0.3, 0), weight: 2 }], // cos with 0 is about 0.95
      [2, { embedding: unit(0, 1, 0), weight: 5 }], // orthogonal to the merged 0+1 voice
    ]);
    const turns = [
      { start: 0, end: 2, speaker: 0 },
      { start: 2.2, end: 3, speaker: 1 },
      { start: 5, end: 6, speaker: 2 },
      { start: 9, end: 10, speaker: 3 }, // no embedding: stays as it is
    ];
    expect(mergeVoices(turns, voices, 0.5)).toEqual([
      { start: 0, end: 3, speaker: 0 },
      { start: 5, end: 6, speaker: 2 },
      { start: 9, end: 10, speaker: 3 },
    ]);
    // A threshold above every pair merges nothing.
    expect(mergeVoices(turns, voices, 0.99)).toHaveLength(4);
    // The inputs are not changed.
    expect(voices.get(0)!.weight).toBe(10);
  });

  test("the streamer by talk time is the voice with the most speech; a tie goes to the lowest id", () => {
    const turns = [
      { start: 0, end: 3, speaker: 2 },
      { start: 3, end: 4, speaker: 0 },
      { start: 4, end: 10, speaker: 1 },
      { start: 10, end: 12, speaker: 2 },
    ];
    expect(streamerByTalkTime(turns)).toBe(1);
    expect(talkTime(turns).get(2)).toBe(5);
    expect(
      streamerByTalkTime([
        { start: 0, end: 1, speaker: 3 },
        { start: 1, end: 2, speaker: 1 },
      ]),
    ).toBe(1);
    expect(streamerByTalkTime([])).toBeUndefined();
  });
});

function transcriptOf(words: Word[]): Transcript {
  return {
    language: "en",
    model: "test",
    segments: [{ start: words[0]!.start, end: words.at(-1)!.end, text: words.map((w) => w.text).join(" "), words }],
  };
}

describe("resolveSpeakers", () => {
  const turns = [
    { start: 0, end: 20, speaker: 0 },
    { start: 20, end: 30, speaker: 1 },
    { start: 30, end: 31, speaker: 2 },
  ];
  const words = [word("hello", 1, 1.5), word("there", 21, 21.5), word("blip", 30.2, 30.6), word("ghost", 50, 50.4)];

  test("without a facecam the voice that talks most is the streamer, the rest are other", async () => {
    const input = transcriptOf(words);
    const { transcript, warnings } = await resolveSpeakers({
      sourcePath: "/nonexistent.mp4",
      webcam: null,
      transcript: input,
      turns,
      engine: "elevenlabs",
    });
    const labels = transcript.segments[0]!.words.map((w) => w.speaker);
    // "ghost" lies outside every turn, so it stays unlabelled.
    expect(labels).toEqual(["streamer", "other", "other", undefined]);
    expect(transcript.speakers).toEqual({ engine: "elevenlabs", streamerBy: "talk-time", count: 3 });
    expect(warnings).toEqual(["No facecam, so the voice that talks most is taken as the streamer"]);
    // The input transcript is not touched.
    expect(input.segments[0]!.words.every((w) => w.speaker === undefined)).toBe(true);
    expect(input.speakers).toBeUndefined();
  });

  test("a local voice with under 3 s of speech is not labelled other", async () => {
    const { transcript } = await resolveSpeakers({
      sourcePath: "/nonexistent.mp4",
      webcam: null,
      transcript: transcriptOf(words),
      turns,
      engine: "local",
    });
    expect(transcript.segments[0]!.words.map((w) => w.speaker)).toEqual(["streamer", "other", undefined, undefined]);
    expect(transcript.speakers).toEqual({ engine: "local", streamerBy: "talk-time", count: 3 });
  });

  test("a local run with many voices and no mouth evidence labels only the streamer guess", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ start: i * 10, end: i * 10 + (i === 0 ? 9 : 5), speaker: i }));
    const spoken = [word("a", 1, 1.4), word("b", 12, 12.4), word("c", 32, 32.4)];
    const { transcript, warnings } = await resolveSpeakers({
      sourcePath: "/nonexistent.mp4",
      webcam: null,
      transcript: transcriptOf(spoken),
      turns: many,
      engine: "local",
    });
    expect(transcript.segments[0]!.words.map((w) => w.speaker)).toEqual(["streamer", undefined, undefined]);
    expect(warnings.join(" ")).toMatch(/8 voices were found, too many to tell apart/);
    // The hosted diarizer is trusted with the same turns.
    const hosted = await resolveSpeakers({
      sourcePath: "/nonexistent.mp4",
      webcam: null,
      transcript: transcriptOf(spoken),
      turns: many,
      engine: "elevenlabs",
    });
    expect(hosted.transcript.segments[0]!.words.map((w) => w.speaker)).toEqual(["streamer", "other", "other"]);
  });

  test("a single voice is the streamer and needs no warning", async () => {
    const { transcript, warnings } = await resolveSpeakers({
      sourcePath: "/nonexistent.mp4",
      webcam: { x: 0, y: 0, w: 10, h: 10 },
      transcript: transcriptOf([word("solo", 1, 2)]),
      turns: [{ start: 0, end: 5, speaker: 4 }],
      engine: "local",
    });
    expect(transcript.segments[0]!.words[0]!.speaker).toBe("streamer");
    expect(transcript.speakers).toEqual({ engine: "local", streamerBy: "talk-time", count: 1 });
    expect(warnings).toEqual([]);
  });

  test("a facecam that cannot be read falls back to talk time with a warning instead of failing", async () => {
    const { transcript, warnings } = await resolveSpeakers({
      sourcePath: "/nonexistent.mp4",
      webcam: { x: 0, y: 0, w: 100, h: 100 },
      transcript: transcriptOf(words),
      turns,
      engine: "elevenlabs",
    });
    expect(transcript.speakers?.streamerBy).toBe("talk-time");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/talks most is taken as the streamer/);
  });

  test("labels from an earlier run do not survive a run that leaves the word unlabelled", async () => {
    const stale = transcriptOf([{ ...word("ghost", 50, 50.4), speaker: "other" }, word("hello", 1, 1.5)]);
    const { transcript } = await resolveSpeakers({
      sourcePath: "/nonexistent.mp4",
      webcam: null,
      transcript: stale,
      turns,
      engine: "elevenlabs",
    });
    expect(transcript.segments[0]!.words.map((w) => w.speaker)).toEqual([undefined, "streamer"]);
  });

  test("no turns: the transcript comes back unlabelled", async () => {
    const input = transcriptOf(words);
    const { transcript, warnings } = await resolveSpeakers({
      sourcePath: "/x.mp4",
      webcam: null,
      transcript: input,
      turns: [],
      engine: "local",
    });
    expect(transcript).toBe(input);
    expect(warnings).toHaveLength(1);
  });
});

describe("mouth signal", () => {
  const turns = [
    { start: 0, end: 10, speaker: 0 },
    { start: 10, end: 20, speaker: 1 },
    { start: 20, end: 30, speaker: 2 },
    // 30-40: nobody speaks.
  ];
  /** One sample every 0.1 s with a level per time range. */
  function samples(level: (t: number) => number): MouthSample[] {
    return Array.from({ length: 400 }, (_, i) => ({ time: i / 10 + 0.05, activity: level(i / 10) }));
  }

  test("the voice that coincides with a moving mouth is the streamer", () => {
    const verdict = streamerByMouth(
      samples((t) => (t < 10 ? 5 : t < 20 ? 1.1 : t < 30 ? 1 : 1)),
      turns,
    );
    expect(verdict.streamers).toEqual([0]);
    // The calm voices were judged too: they are the ones a caller may call "other".
    expect(verdict.judged.toSorted((a, b) => a - b)).toEqual([0, 1, 2]);
    expect(verdict.quiet).toBeCloseTo(1);
  });

  test("a streamer split into several voices keeps all of them; a calm voice is left out", () => {
    const verdict = streamerByMouth(
      samples((t) => (t < 20 ? 4 : 1)),
      turns,
    );
    expect(verdict.streamers.toSorted((a, b) => a - b)).toEqual([0, 1]);
  });

  test("a face that moves just as much when nobody speaks proves nothing", () => {
    expect(
      streamerByMouth(
        samples(() => 3),
        turns,
      ).streamers,
    ).toEqual([]);
  });

  test("video noise is not a mouth", () => {
    expect(
      streamerByMouth(
        samples((t) => (t < 10 ? 0.1 : 0.01)),
        turns,
      ).streamers,
    ).toEqual([]);
  });

  test("a voice with too few frames is not judged", () => {
    // Voice 0 has 1.5 s of frames (15 < 20), the quiet stretch has plenty.
    const few = samples((t) => (t < 1.5 ? 5 : 1)).filter((s) => s.time < 1.5 || s.time >= 30);
    expect(streamerByMouth(few, turns).streamers).toEqual([]);
  });

  test("without a quiet baseline one voice alone cannot be judged, two can", () => {
    const talking = (level: (t: number) => number) =>
      Array.from({ length: 200 }, (_, i) => ({ time: i / 10 + 0.05, activity: level(i / 10) }));
    expect(
      streamerByMouth(
        talking(() => 5),
        turns.slice(0, 1),
      ).streamers,
    ).toEqual([]);
    expect(
      streamerByMouth(
        talking((t) => (t < 10 ? 5 : 1)),
        turns.slice(0, 2),
      ).streamers,
    ).toEqual([0]);
  });

  test("windows cover solo speech of each voice and pauses, and never overlap other voices", () => {
    const overlapping = [...turns, { start: 4, end: 6, speaker: 1 }];
    const windows = mouthWindows(overlapping);
    expect(windows.length).toBeGreaterThan(0);
    // The overlapped turn of voice 0 (0-10 contains 4-6 of voice 1) is not solo.
    expect(windows.some((w) => w.start >= 0 && w.end <= 10 && w.end - w.start <= 6 && w.start < 6 && w.end > 4)).toBe(
      false,
    );
    // The pause after 31 is represented.
    const pause = mouthWindows([...turns.slice(0, 2), { start: 40, end: 50, speaker: 0 }]);
    expect(pause.some((w) => w.start >= 20 && w.end <= 40)).toBe(true);
  });
});

describe("ElevenLabs", () => {
  const words = [
    { text: "Hello", type: "word", start: 0.5, end: 0.9, speaker_id: "speaker_1" },
    { text: " ", type: "spacing", start: 0.9, end: 1.0, speaker_id: "speaker_1" },
    { text: "world.", type: "word", start: 1.0, end: 1.5, speaker_id: "speaker_1" },
    { text: "(laughter)", type: "audio_event", start: 1.6, end: 2.0, speaker_id: "speaker_0" },
    { text: "Selamat", type: "word", start: 2.2, end: 2.6, speaker_id: "speaker_0" },
    { text: "pagi", type: "word", start: 2.7, end: 3.1, speaker_id: "speaker_0" },
    { text: "Again", type: "word", start: 9, end: 9.4, speaker_id: "speaker_1" },
  ];

  test("maps words, turns and language; spacing rows are dropped and audio events are kept apart", () => {
    const { transcript, turns, warnings } = mapElevenLabsResponse(
      { language_code: "ind", words: words as never },
      "auto",
      12,
    );
    expect(warnings).toEqual([]);
    expect(transcript.language).toBe("id");
    expect(transcript.model).toBe("scribe_v3");
    // One segment per sentence per voice: "Hello world." / "Selamat pagi" (other voice) / "Again".
    expect(transcript.segments.map((s) => s.text)).toEqual(["Hello world.", "Selamat pagi", "Again"]);
    expect(transcript.segments[1]!.words.map((w) => [w.text, w.start, w.end])).toEqual([
      ["Selamat", 2.2, 2.6],
      ["pagi", 2.7, 3.1],
    ]);
    // Ids are renumbered in order of first appearance; the first voice is 0.
    expect(turns).toEqual([
      { start: 0.5, end: 1.5, speaker: 0 },
      { start: 2.2, end: 3.1, speaker: 1 },
      { start: 9, end: 9.4, speaker: 0 },
    ]);
    // The "(laughter)" row is an event, not a caption word.
    expect(transcript.audioEvents).toEqual([{ start: 1.6, end: 2, label: "laughter" }]);
    expect(transcript.segments.flatMap((s) => s.words).some((w) => w.text.includes("laughter"))).toBe(false);
  });

  test("audio events are normalized, clamped and sorted; no events leaves the field out", () => {
    const row = (text: string, start: number | null, end: number | null) => ({ text, type: "audio_event", start, end });
    const mapped = mapElevenLabsResponse(
      {
        language_code: "eng",
        words: [
          { text: "Hi", type: "word", start: 1, end: 1.4, speaker_id: "speaker_0" },
          row("[Screams]", 8, 9),
          row("(Footsteps)", 2, 3),
          row("(laughing)", 4, null),
          row("()", 5, 6),
          row("(applause)", null, null),
          row("(laughs)", 11.9, 15),
        ] as never,
      },
      "en",
      12,
    );
    expect(mapped.transcript.audioEvents).toEqual([
      { start: 2, end: 3, label: "footsteps" },
      { start: 4, end: 4.05, label: "laughter" },
      { start: 8, end: 9, label: "screaming" },
      { start: 11.9, end: 12, label: "laughter" },
    ]);
    expect(mapped.transcript.segments.map((s) => s.text)).toEqual(["Hi"]);

    const quiet = mapElevenLabsResponse({ language_code: "eng", words: words.slice(0, 3) as never }, "en", 12);
    expect("audioEvents" in quiet.transcript).toBe(false);
  });

  test("an empty response warns instead of failing", () => {
    const { transcript, turns, warnings } = mapElevenLabsResponse({ language_code: "eng", words: [] }, "en", 5);
    expect(transcript.segments).toEqual([]);
    expect(turns).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  async function withServer<T>(
    handler: (request: Request) => Response | Promise<Response>,
    run: (url: string) => Promise<T>,
  ): Promise<T> {
    const server = Bun.serve({ port: 0, fetch: handler });
    try {
      return await run(`http://127.0.0.1:${server.port}`);
    } finally {
      await server.stop(true);
    }
  }

  async function audioFile(): Promise<{ path: string; cleanup: () => Promise<void> }> {
    const dir = await mkdtemp(join(tmpdir(), "gclip-diarize-"));
    const path = join(dir, "audio.wav");
    await writeFile(path, new Uint8Array(64));
    return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
  }

  test("sends the key, model and diarize options and returns the mapped transcript", async () => {
    await updateSettings({ elevenLabsApiKey: "secret-key" });
    const audio = await audioFile();
    const seen: { key: string | null; path: string; fields: Record<string, string>; fileSize: number }[] = [];
    try {
      await withServer(
        async (request) => {
          const form = await request.formData();
          const fields: Record<string, string> = {};
          for (const [name, value] of form.entries()) if (typeof value === "string") fields[name] = value;
          const file = form.get("file");
          seen.push({
            key: request.headers.get("xi-api-key"),
            path: new URL(request.url).pathname,
            fields,
            fileSize: file instanceof File ? file.size : -1,
          });
          return Response.json({ language_code: "eng", words });
        },
        async (url) => {
          Bun.env.GCLIP_ELEVENLABS_URL = url;
          const progress: number[] = [];
          const result = await diarizeAudio(
            "elevenlabs",
            {
              audioPath: audio.path,
              transcript: { language: "en", model: "whisper", segments: [] },
              language: "en",
              duration: 12,
            },
            (p) => progress.push(p),
          );
          expect(result.transcript.model).toBe("scribe_v3");
          expect(result.turns).toHaveLength(3);
          expect(progress.at(-1)).toBe(1);
        },
      );
    } finally {
      await audio.cleanup();
    }
    expect(seen).toEqual([
      {
        key: "secret-key",
        path: "/v1/speech-to-text",
        fields: {
          model_id: "scribe_v3",
          diarize: "true",
          timestamps_granularity: "word",
          tag_audio_events: "true",
          language_code: "en",
        },
        fileSize: 64,
      },
    ]);
  });

  test("language auto leaves language_code out so the vendor detects it", async () => {
    await updateSettings({ elevenLabsApiKey: "k" });
    const audio = await audioFile();
    let fields: string[] = [];
    try {
      await withServer(
        async (request) => {
          fields = [...(await request.formData()).keys()];
          return Response.json({ language_code: "eng", words: [] });
        },
        async (url) => {
          Bun.env.GCLIP_ELEVENLABS_URL = url;
          const result = await transcribeWithElevenLabs({ audioPath: audio.path, language: "auto", duration: 5 });
          expect(result.warnings).toHaveLength(1);
        },
      );
    } finally {
      await audio.cleanup();
    }
    expect(fields).not.toContain("language_code");
  });

  test("a rejected key and a missing key give clear errors", async () => {
    const audio = await audioFile();
    try {
      expect(await failure(transcribeWithElevenLabs({ audioPath: audio.path, language: "en", duration: 5 }))).toContain(
        "No ElevenLabs API key",
      );
      await updateSettings({ elevenLabsApiKey: "bad" });
      await withServer(
        () => Response.json({ detail: { status: "invalid_api_key", message: "Invalid API key" } }, { status: 401 }),
        async (url) => {
          Bun.env.GCLIP_ELEVENLABS_URL = url;
          const message = await failure(
            transcribeWithElevenLabs({ audioPath: audio.path, language: "en", duration: 5 }),
          );
          expect(message).toContain("HTTP 401 (the API key was rejected): Invalid API key");
        },
      );
      await withServer(
        () => Response.json({ detail: [{ msg: "file too short" }] }, { status: 422 }),
        async (url) => {
          Bun.env.GCLIP_ELEVENLABS_URL = url;
          const message = await failure(
            transcribeWithElevenLabs({ audioPath: audio.path, language: "en", duration: 5 }),
          );
          expect(message).toContain("HTTP 422: file too short");
        },
      );
    } finally {
      await audio.cleanup();
    }
  });
});

const modelsInstalled =
  (await Bun.file(SPEAKER_MODELS.segmentation.path).exists()) &&
  (await Bun.file(SPEAKER_MODELS.embedding.path).exists());

/** A 16 kHz mono s16 WAV of silence. */
function silentWav(seconds: number): Uint8Array {
  const samples = seconds * 16000;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, text: string) => text.split("").forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  tag(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}

describe("local diarization", () => {
  // Needs the models `bun run setup` downloads when speakers = local; skipped where they are not installed.
  test.skipIf(!modelsInstalled)(
    "runs the sherpa worker over a WAV (also in chunks) and finds no speech in silence",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "gclip-diarize-"));
      try {
        const path = join(dir, "silence.wav");
        await writeFile(path, silentWav(12));
        const progress: number[] = [];
        expect(await diarizeLocal(path, (p) => progress.push(p))).toEqual([]);
        expect(progress.at(-1)).toBe(1);
        expect(await diarizeLocal(path, undefined, undefined, { chunkSeconds: 5 })).toEqual([]);
        const aborted = AbortSignal.abort(new Error("stop"));
        expect(await failure(diarizeLocal(path, undefined, aborted))).toBe("stop");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!modelsInstalled)("an abort between chunks or during a chunk settles instead of hanging", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gclip-diarize-"));
    try {
      const path = join(dir, "silence.wav");
      await writeFile(path, silentWav(12));
      const settles = (promise: Promise<unknown>) =>
        Promise.race([failure(promise), Bun.sleep(5000).then(() => "hung")]);

      // Aborted from the progress callback of chunk 2, i.e. after chunk 1's worker job settled.
      const between = new AbortController();
      const run = diarizeLocal(
        path,
        (_, message) => {
          if (message?.includes("(2/")) between.abort(new Error("between"));
        },
        between.signal,
        { chunkSeconds: 5 },
      );
      expect(await settles(run)).toBe("between");

      // Aborted while the first chunk is being worked on.
      const during = new AbortController();
      setTimeout(() => during.abort(new Error("during")), 20);
      expect(await settles(diarizeLocal(path, undefined, during.signal))).toBe("during");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the doctor reports both model files", async () => {
    const statuses = await speakerModelStatuses();
    expect(statuses.map((s) => s.name)).toEqual([
      "sherpa-pyannote-segmentation-3-0.onnx",
      "nemo_en_titanet_small.onnx",
    ]);
    expect(statuses.every((s) => s.ok === modelsInstalled)).toBe(true);
  });
});

const faceModel = await Bun.file(MODELS.face.path).exists();

describe("sampleMouth failure and abort", () => {
  const webcam = { x: 0, y: 0, w: 100, h: 100 };
  const windows = Array.from({ length: 12 }, (_, i) => ({ start: i * 5, end: i * 5 + 3 }));
  let dir = "";
  let previous: string | undefined;

  /** A stand-in ffmpeg that logs each start and then fails (`failFirst`) or just blocks until killed. */
  async function fakeFfmpeg(failFirst: boolean): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "gclip-fakeffmpeg-"));
    const log = join(dir, "calls.log");
    const bin = join(dir, "ffmpeg");
    await writeFile(
      bin,
      `#!/bin/sh\necho x >> "${log}"\n${failFirst ? `mkdir "${dir}/failed" 2>/dev/null && { echo boom >&2; exit 1; }\n` : ""}exec sleep 30\n`,
    );
    await chmod(bin, 0o755);
    previous = Bun.env.FFMPEG_BIN;
    Bun.env.FFMPEG_BIN = bin;
    return log;
  }

  afterEach(async () => {
    if (previous === undefined) delete Bun.env.FFMPEG_BIN;
    else Bun.env.FFMPEG_BIN = previous;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  test.skipIf(!faceModel)("one failing window stops the other workers instead of decoding on", async () => {
    const log = await fakeFfmpeg(true);
    const started = Date.now();
    expect(await failure(sampleMouth("/nonexistent.mp4", webcam, windows))).toContain("ffmpeg exited with code 1");
    expect(Date.now() - started).toBeLessThan(5000);
    await Bun.sleep(300);
    // Three workers began one window each; nobody picked up the other nine.
    expect((await readFile(log, "utf8")).trim().split("\n").length).toBeLessThanOrEqual(3);
  });

  test.skipIf(!faceModel)("an abort mid-run settles promptly with the abort reason", async () => {
    const log = await fakeFfmpeg(false);
    const controller = new AbortController();
    // Abort once the workers are decoding (the first ffmpeg start), not on a fixed delay.
    void (async () => {
      while (!(await Bun.file(log).exists())) await Bun.sleep(10);
      controller.abort(new Error("stop"));
    })();
    const started = Date.now();
    expect(await failure(sampleMouth("/nonexistent.mp4", webcam, windows, controller.signal))).toBe("stop");
    expect(Date.now() - started).toBeLessThan(5000);
    await Bun.sleep(300);
    expect((await readFile(log, "utf8")).trim().split("\n").length).toBeLessThanOrEqual(3);
  });
});
