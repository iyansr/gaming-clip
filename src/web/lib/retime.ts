import { buildMainTimeMap, hasRetiming, type TimeMap, type TimeMapClip } from "../../shared/timemap";

/**
 * The clip pass' time map when the preview has to follow it (the clip has beats or a slowmo item), else null: a plain
 * clip keeps the "output = source - clip start" playback and drawing it always had.
 */
export function retimeMap(clip: TimeMapClip): TimeMap | null {
  return hasRetiming(clip) ? buildMainTimeMap(clip) : null;
}

/**
 * Output time of a source moment. A moment in a cut stretch (the playhead can rest there while scrubbing the source
 * axis) maps to the nearest edge of the played material, so the readout and the picture never jump to 0.
 */
export function outputAt(map: TimeMap, src: number): number {
  const hit = map.toOutput(src)[0];
  if (hit !== undefined) return hit;
  let best = 0;
  let distance = Infinity;
  for (const s of map.segments) {
    const before = s.srcStart - src;
    const after = src - s.srcEnd;
    const d = Math.max(before, after);
    if (d < distance) {
      distance = d;
      best = before > 0 ? s.outStart : s.outStart + (s.srcEnd - s.srcStart) / s.rate;
    }
  }
  return best;
}

/** Source moment shown at an output time of the clip pass, held inside the played material. */
export function sourceAt(map: TimeMap, out: number): number {
  const last = map.segments.at(-1);
  if (!last) return 0;
  return map.toSource(Math.min(Math.max(0, out), map.duration)) ?? last.srcEnd;
}
