/**
 * The one mapping between source time and output time. Render (picture, audio, captions), quality checks,
 * thumbnails and the editor preview all use it, so none of them assumes "output = source - clip start".
 *
 * What changes the mapping: story beats (the output plays their source ranges in beat order, and the teaser is
 * ignored), slowmo items (a stretch of the source plays slower and takes longer), the teaser (a copy of a range of the
 * clip at the front), and the intro and outro videos. Isomorphic: only type imports.
 */
import type { Beat, ClipTimeline, SlowmoItem, TimelineItem } from "./types";

/** One stretch of the source that plays at a constant speed: `rate` source seconds per output second. */
export interface TimeSegment {
  srcStart: number;
  srcEnd: number;
  /** Output seconds at which the segment starts. */
  outStart: number;
  rate: number;
}

/** A source range and where it plays. */
export interface MappedRange {
  srcStart: number;
  srcEnd: number;
  outStart: number;
  outEnd: number;
}

export interface TimeMap {
  /** Output length, seconds (intro, teaser, clip, outro included when asked for). */
  duration: number;
  /** Segments in output order. A source moment inside the teaser is covered by two segments. */
  segments: TimeSegment[];
  /** Every output time at which the source moment plays: none when it is cut, two inside a teaser copy. */
  toOutput(src: number): number[];
  /** The source moment shown at an output time; null in the intro and the outro, or past the end. */
  toSource(out: number): number | null;
  /** The pieces of a source range that play, in output order (a range over a teaser copy has two). */
  rangeToOutput(start: number, end: number): MappedRange[];
}

/** What the output is built from: the clip range, and the timeline's beats, slowmo items and teaser. */
export interface TimeMapClip {
  start: number;
  end: number;
  timeline: Pick<ClipTimeline, "items" | "teaser" | "beats">;
}

const EPS = 1e-6;
/** Pieces shorter than this (seconds) are rounding dust, not content. */
const MIN_PIECE = 1e-3;

const segmentLength = (s: TimeSegment) => (s.srcEnd - s.srcStart) / s.rate;

const slowmoOf = (items: TimelineItem[]) =>
  items.filter((item): item is SlowmoItem => item.kind === "slowmo").toSorted((a, b) => a.start - b.start);

/** True when the clip's output is not simply "the clip from start to end": it has beats or a slowmo over the clip. */
export function hasRetiming(clip: TimeMapClip): boolean {
  if ((clip.timeline.beats?.length ?? 0) > 0) return true;
  return slowmoOf(clip.timeline.items).some(
    (item) => Math.min(item.end, clip.end) - Math.max(item.start, clip.start) > MIN_PIECE,
  );
}

/** The source ranges the output plays, in play order: the beats clipped to the clip, or the whole clip. */
function baseRanges(clip: TimeMapClip): { start: number; end: number }[] {
  const beats: Beat[] = clip.timeline.beats ?? [];
  if (beats.length === 0) return [{ start: clip.start, end: clip.end }];
  return beats
    .map((beat) => ({ start: Math.max(beat.start, clip.start), end: Math.min(beat.end, clip.end) }))
    .filter((range) => range.end - range.start > MIN_PIECE);
}

/** Cuts the ranges at the slowmo items and merges neighbours that continue each other at the same speed. */
function mainSegments(clip: TimeMapClip): TimeSegment[] {
  const slow = slowmoOf(clip.timeline.items);
  const pieces: { srcStart: number; srcEnd: number; rate: number }[] = [];
  for (const range of baseRanges(clip)) {
    let cursor = range.start;
    for (const item of slow) {
      if (item.end <= cursor + EPS || item.start >= range.end - EPS) continue;
      const from = Math.max(item.start, cursor);
      const to = Math.min(item.end, range.end);
      if (from > cursor + EPS) pieces.push({ srcStart: cursor, srcEnd: from, rate: 1 });
      pieces.push({ srcStart: from, srcEnd: to, rate: item.rate });
      cursor = to;
    }
    if (range.end > cursor + EPS) pieces.push({ srcStart: cursor, srcEnd: range.end, rate: 1 });
  }
  const merged: typeof pieces = [];
  for (const piece of pieces) {
    const last = merged.at(-1);
    if (last && last.rate === piece.rate && Math.abs(last.srcEnd - piece.srcStart) < EPS) last.srcEnd = piece.srcEnd;
    else merged.push({ ...piece });
  }
  let out = 0;
  return merged.map((piece) => {
    const segment = { ...piece, outStart: out };
    out += segmentLength(segment);
    return segment;
  });
}

function makeMap(segments: TimeSegment[], duration: number): TimeMap {
  return {
    duration,
    segments,
    toOutput(src) {
      const hits = segments.filter((s) => src >= s.srcStart - EPS && src < s.srcEnd - EPS);
      // The very end of the last range belongs to it (a word that ends exactly there).
      const matching = hits.length > 0 ? hits : segments.filter((s) => Math.abs(src - s.srcEnd) <= EPS);
      return matching.map((s) => s.outStart + (src - s.srcStart) / s.rate);
    },
    toSource(out) {
      if (out < 0) return null;
      for (const s of segments) {
        const end = s.outStart + segmentLength(s);
        if (out >= s.outStart - EPS && out < end - EPS) return s.srcStart + (out - s.outStart) * s.rate;
      }
      const last = segments.at(-1);
      if (last && Math.abs(out - (last.outStart + segmentLength(last))) <= EPS) return last.srcEnd;
      return null;
    },
    rangeToOutput(start, end) {
      const mapped: MappedRange[] = [];
      for (const s of segments) {
        const a = Math.max(start, s.srcStart);
        const b = Math.min(end, s.srcEnd);
        if (b - a <= MIN_PIECE * s.rate) continue;
        mapped.push({
          srcStart: a,
          srcEnd: b,
          outStart: s.outStart + (a - s.srcStart) / s.rate,
          outEnd: s.outStart + (b - s.srcStart) / s.rate,
        });
      }
      return mapped;
    },
  };
}

/**
 * Map of the clip pass alone (what `renderClip` encodes before intro, teaser and outro are glued around it).
 * Output time 0 is the first frame of the pass; the teaser is not part of it.
 */
export function buildMainTimeMap(clip: TimeMapClip): TimeMap {
  const segments = mainSegments(clip);
  const last = segments.at(-1);
  return makeMap(segments, last ? last.outStart + segmentLength(last) : 0);
}

/** The teaser range clipped to the clip, in source time; null without a teaser, with beats, or when nothing is left. */
export function teaserSource(clip: TimeMapClip): { start: number; end: number } | null {
  const { teaser, beats } = clip.timeline;
  if (!teaser || (beats?.length ?? 0) > 0) return null;
  const start = Math.max(clip.start, teaser.start);
  const end = Math.min(clip.end, teaser.end);
  return end - start > MIN_PIECE ? { start, end } : null;
}

/**
 * Map of the finished file: intro video, teaser copy, the clip pass, outro video, back to back. Segments of the
 * intro and the outro do not exist (they show no source), but `duration` includes them. With beats the teaser is
 * ignored.
 */
export function buildTimeMap(
  clip: TimeMapClip,
  extras: { introDuration?: number; outroDuration?: number } = {},
): TimeMap {
  const intro = extras.introDuration ?? 0;
  const outro = extras.outroDuration ?? 0;
  const main = buildMainTimeMap(clip);
  const teaser = teaserSource(clip);
  const pieces = teaser ? main.rangeToOutput(teaser.start, teaser.end) : [];
  const first = pieces[0];
  const copy: TimeSegment[] = pieces.map((p) => ({
    srcStart: p.srcStart,
    srcEnd: p.srcEnd,
    outStart: intro + p.outStart - first!.outStart,
    rate: (p.srcEnd - p.srcStart) / (p.outEnd - p.outStart),
  }));
  const teaserLength = first ? pieces[pieces.length - 1]!.outEnd - first.outStart : 0;
  const shift = intro + teaserLength;
  const segments = [...copy, ...main.segments.map((s) => ({ ...s, outStart: s.outStart + shift }))];
  return makeMap(segments, shift + main.duration + outro);
}

/**
 * The teaser as a range of the clip pass (output seconds from its start), or null. Slowmo inside the teaser lengthens
 * it; without slowmo this is the plain `start - clip.start`.
 */
export function teaserInMain(clip: TimeMapClip): { start: number; length: number } | null {
  const teaser = teaserSource(clip);
  if (!teaser) return null;
  const pieces = buildMainTimeMap(clip).rangeToOutput(teaser.start, teaser.end);
  const first = pieces[0];
  const last = pieces.at(-1);
  return first && last ? { start: first.outStart, length: last.outEnd - first.outStart } : null;
}

/**
 * Items moved from source time to the time of the clip pass: cut to the segments that play (an item over a cut piece
 * keeps the played parts only) and stretched by slowmo. An item over several pieces becomes one item per piece, the
 * extra ones with the id `<id>~<n>`; the order of the items is kept (it is the paint order).
 */
export function mapItems<T extends TimelineItem>(items: T[], map: TimeMap): T[] {
  const mapped: T[] = [];
  for (const item of items) {
    map.rangeToOutput(item.start, item.end).forEach((piece, i) => {
      mapped.push({ ...item, id: i === 0 ? item.id : `${item.id}~${i}`, start: piece.outStart, end: piece.outEnd });
    });
  }
  return mapped;
}

interface TimedWord {
  start: number;
  end: number;
}

/**
 * Words moved to the time of the clip pass. A word belongs to the segment that holds its middle and is clipped to it;
 * words in cut stretches vanish. Every other field (text, speaker) is kept. Sorted by output start.
 */
export function mapWords<T extends TimedWord>(words: T[], map: TimeMap): T[] {
  const mapped: T[] = [];
  for (const word of words) {
    const middle = (word.start + word.end) / 2;
    const segment = map.segments.find((s) => middle >= s.srcStart && middle < s.srcEnd);
    if (!segment) continue;
    const a = Math.max(word.start, segment.srcStart);
    const b = Math.min(word.end, segment.srcEnd);
    mapped.push({
      ...word,
      start: segment.outStart + (a - segment.srcStart) / segment.rate,
      end: segment.outStart + (b - segment.srcStart) / segment.rate,
    });
  }
  return mapped.toSorted((a, b) => a.start - b.start);
}
