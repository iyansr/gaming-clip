/**
 * Domain types shared by the pipeline (src/core), the server and the web UI.
 * All times are seconds on the source video's timeline unless stated otherwise.
 * All rects are pixels in the source video's frame unless stated otherwise.
 */

/** Who said a word (Advanced mode, speakers feature): the streamer on the facecam, or any other voice. */
export type Speaker = "streamer" | "other";

export interface Word {
  text: string;
  start: number;
  end: number;
  /** Absent when speakers were not labelled. */
  speaker?: Speaker;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
  words: Word[];
}

export interface Transcript {
  /** ISO 639-1 code detected or forced, e.g. "en", "id". */
  language: string;
  /** Whisper model file name used. */
  model: string;
  segments: Segment[];
  /** Set when words carry `speaker`: which diarizer labelled them and how the streamer was identified. */
  speakers?: {
    engine: "local" | "elevenlabs";
    /** "mouth": speaker whose words best match mouth movement in the facecam; "talk-time": most talk time. */
    streamerBy: "mouth" | "talk-time";
    /** Anonymous speakers found. */
    count: number;
  };
  /**
   * Non-speech sounds heard in the audio (Advanced mode), e.g. "laughter", "screaming", "applause". Lowercase label
   * without brackets. Absent when not detected.
   */
  audioEvents?: { start: number; end: number; label: string }[];
}

/** RMS loudness of the audio track, one value per `step` seconds, in dBFS (<= 0, silence ~ -90). */
export interface LoudnessEnvelope {
  step: number;
  rms: number[];
}

/**
 * Events measured on the source by one ffmpeg pass (Advanced mode, "events" feature), stored as events.json.
 * An impact is a low-band audio onset that coincides with a frame-difference spike ("a jolt and a thud").
 */
export interface SourceEvents {
  /** `strength` is 0..1. */
  impacts: { time: number; strength: number }[];
  /** Silent stretches of the audio. */
  quiet: { start: number; end: number }[];
  /** Stretches where the picture does not change. */
  frozen: { start: number; end: number }[];
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface SourceMeta {
  /** Original YouTube URL or absolute local file path. */
  input: string;
  /** YouTube video id; null for local files. */
  videoId: string | null;
  title: string;
  channel: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
}

/** "auto" = detector result, "manual" = set by the user, "none" = user said there is no webcam. */
export type WebcamSource = "auto" | "manual" | "none";

export interface Webcam {
  /** Webcam overlay rectangle in source pixels; null when none was found / user disabled it. */
  rect: Rect | null;
  /** 0..1 detector confidence; 1 for manual. */
  confidence: number;
  source: WebcamSource;
}

/**
 * How the 16:9 source is reframed into the vertical short.
 * - split:  webcam panel on top, gameplay crop below (falls back to `fill` without a webcam rect)
 * - fill:   gameplay cropped to fill the whole frame
 * - fit:    whole source frame centered over a blurred copy of itself
 * - custom: free-form `ClipSettings.custom` (gameplay and webcam placed anywhere, styled webcam, chosen background)
 */
export type LayoutMode = "split" | "fill" | "fit" | "custom";

/** Base canvas behind the custom layout's elements. */
export type LayoutBackground =
  | { kind: "blur" }
  | { kind: "color"; color: string }
  /** `file` is a basename inside the project's assets directory (uploaded by the user). */
  | { kind: "image"; file: string };

/** One piece of the source placed on the output: `src` in source pixels, `dst` in output pixels (may reach past the frame edges). */
export interface LayoutElement {
  src: Rect;
  dst: Rect;
}

export interface CamElement extends LayoutElement {
  /** Soft edge width in output px (0 = hard edge). */
  feather: number;
  /** Corner radius in output px (half the shorter side = circle/pill). */
  radius: number;
  /** Border width in output px (0 = none) and its colour (#rrggbb). */
  border: number;
  borderColor: string;
}

export interface CustomLayout {
  background: LayoutBackground;
  /** Null hides the element. Painted in this order: background, game, cam. */
  game: LayoutElement | null;
  cam: CamElement | null;
}

export interface ClipSettings {
  layout: LayoutMode;
  /** 0..1 horizontal focus of the gameplay crop; 0.5 = centered. Not used by `custom`. */
  focusX: number;
  /** Free-form layout; used when `layout` is "custom", kept (but ignored) otherwise so switching back restores it. */
  custom: CustomLayout | null;
  subtitles: boolean;
  /** Id of a preset in CAPTION_STYLES (src/shared/captions.ts). */
  captionStyle: string;
  /** 0..1 vertical center of the caption block in the output frame. */
  captionY: number;
  /** Overlays painted on every frame (under the captions), in paint order. */
  watermarks: Watermark[];
  /** Library video (LibraryItem.file, kind "video") played before / after the clip; null = none. */
  intro: string | null;
  outro: string | null;
}

interface WatermarkBase {
  /** Stable id (short random string) so the editor can select and update one overlay. */
  id: string;
  /** Centre of the overlay in output pixels (1080x1920 frame); may lie partly outside the frame. */
  x: number;
  y: number;
  /** Clockwise rotation in degrees, -180..180. */
  rotation: number;
  /** 0..1 */
  opacity: number;
  /** Also paint it on the clip's thumbnail. */
  onThumbnail: boolean;
}

export interface TextWatermark extends WatermarkBase {
  kind: "text";
  /** Single line, at most 120 characters. */
  text: string;
  /** Must be a family in CAPTION_FONTS. */
  font: string;
  /** Font size in output px; resizing a text overlay changes this. */
  size: number;
  color: string;
  /** Outline width in output px (0 = none) and its colour. */
  stroke: number;
  strokeColor: string;
}

export interface ImageWatermark extends WatermarkBase {
  kind: "image";
  /** Basename in the project's assets directory (uploaded like custom-layout backgrounds). */
  file: string;
  /** Width in output px; height follows the image's aspect ratio. Resizing changes this. */
  width: number;
}

export type Watermark = TextWatermark | ImageWatermark;

/** Post text for one platform; hashtags are stored without the leading `#`. */
export interface SocialPost {
  caption: string;
  hashtags: string[];
}

export interface YoutubeShortPost {
  /** At most 100 characters. */
  title: string;
  description: string;
  hashtags: string[];
}

/** Ready-to-paste post text for a rendered short, generated on request by the highlight AI. */
export interface ClipSocial {
  /** Language the text was written in (ISO code). */
  language: string;
  instagram: SocialPost;
  tiktok: SocialPost;
  youtube: YoutubeShortPost;
  generatedAt: string;
  /** Clip range it was written for; differs from the clip once the clip is trimmed. */
  start: number;
  end: number;
}

export type ClipSource = "heuristic" | "llm" | "agent" | "manual";
export type RenderStatus = "idle" | "queued" | "rendering" | "done" | "error";

export interface ClipRender {
  status: RenderStatus;
  /** 0..1 */
  progress: number;
  error?: string;
  /** File name inside the project's clips directory, set when status is "done". */
  file?: string;
  renderedAt?: string;
}

export type QaCheck = "flash" | "black" | "frozen" | "loudness" | "truePeak" | "soundOverVoice" | "captionSync";

/** Measured checks of a rendered clip (Advanced mode, "quality checks" feature). Times are seconds into the output file. */
export interface ClipQa {
  passed: boolean;
  faults: { check: QaCheck; time: number | null; detail: string }[];
  /** Integrated loudness (LUFS) and true peak (dBTP) of the render, when measured. */
  loudness: number | null;
  truePeak: number | null;
  checkedAt: string;
  /** Render it was measured on (ClipRender.renderedAt); a newer render makes it stale. */
  renderedAt: string;
}

/** Cover image of a clip: one reframed source frame with a headline, 1080x1920 JPEG. */
export interface ClipThumbnail {
  /** Source time of the frame; null = pick automatically (sharp frame near the clip's loudest moment). */
  time: number | null;
  /** Headline; `*word*` marks accent words; "" = no text; null = use the clip title. */
  text: string | null;
  /** Id of a preset in THUMBNAIL_STYLES (src/shared/thumbnail.ts). */
  style: string;
  /** 0..1 vertical center of the headline in the output frame. */
  textY: number;
  /** File name inside the project's clips directory, set once generated; cleared by any change that affects it. */
  file?: string;
  generatedAt?: string;
  /** Source time the generated file shows (the resolved value when `time` is null). */
  usedTime?: number;
}

export interface Clip {
  id: string;
  start: number;
  end: number;
  title: string;
  /** Why this moment was picked. */
  reason: string;
  /** 0..100 */
  score: number;
  source: ClipSource;
  /** Chosen by the user for rendering. */
  selected: boolean;
  settings: ClipSettings;
  render: ClipRender;
  thumbnail: ClipThumbnail;
  /** Null until generated (manual action). */
  social: ClipSocial | null;
  /** Effects, overlays and sounds placed on the clip by the editor or the AI edit. */
  timeline: ClipTimeline;
  /** Set after a render when Advanced quality checks ran; absent on clips never checked. */
  qa?: ClipQa;
  /** Advanced review verdict; absent when never reviewed. */
  review?: ClipReview;
  /** Review job in progress or failed; absent when idle (the verdict itself is `review`). */
  reviewJob?: { status: "queued" | "running" | "error"; round?: number; error?: string };
  /** Uploads, newest last; absent when never posted. */
  posts?: ClipPost[];
}

// ---------------------------------------------------------------------------------------------
// Editor timeline. Every time is a SOURCE time (like Clip.start/end), so trimming the clip does not
// move an effect off the moment it belongs to; items outside [clip.start, clip.end] are not rendered.
// ---------------------------------------------------------------------------------------------

interface TimelineItemBase {
  /** Stable short random id. */
  id: string;
  start: number;
  /** > start. */
  end: number;
}

/** Punch-in: the frame scales about the focus point, which stays where it is on screen. */
export interface ZoomItem extends TimelineItemBase {
  kind: "zoom";
  /** 1.05..3 */
  scale: number;
  /** Focus point, 0..1 of the output frame. */
  x: number;
  y: number;
  /** punch: snaps in (0.08 s) and out (0.12 s); smooth: eases over 0.4 s each way. */
  ease: ZoomEase;
}
/** slow: long push-in, eases over the whole item (for 2 s and longer items). */
export type ZoomEase = "punch" | "smooth" | "slow";

/** Camera shake of the whole frame. */
export interface ShakeItem extends TimelineItemBase {
  kind: "shake";
  /** 0.1..1; 1 = 40 px at 1080 wide. */
  intensity: number;
}

/** Solid colour over the frame that fades from 85% to 0 over the item. */
export interface FlashItem extends TimelineItemBase {
  kind: "flash";
  /** #rrggbb */
  color: string;
}

/** cold / warm: colour grades (eq / colorbalance) for regret, danger and similar beats. */
export type LookId = "deepfry" | "bw" | "blur" | "cold" | "warm";
/** Colour treatment of the whole frame (under overlays and captions). */
export interface LookItem extends TimelineItemBase {
  kind: "look";
  look: LookId;
}

export type OverlayAnimation = "pop" | "shake" | "slide" | "none";
/**
 * Timed text or sticker. `element` uses the watermark shapes; an image element's `file` is a LIBRARY file
 * (kind "sticker"), not a project asset. `onThumbnail` is ignored.
 */
export interface OverlayItem extends TimelineItemBase {
  kind: "overlay";
  element: Watermark;
  /**
   * Also drawn over the teaser (hook replay), starting with it and lasting min(item length, teaser length), so an
   * opening headline is on screen from the first frame of the short. Ignored without a teaser.
   */
  overTeaser: boolean;
  animation: OverlayAnimation;
}

/** A library sound (kind "sound") mixed over the clip audio from `start`; `end` trims it. */
export interface SoundItem extends TimelineItemBase {
  kind: "sound";
  file: string;
  /** 0..2 */
  volume: number;
}

/**
 * Music bed: a library sound (kind "sound") with a mood, looped or trimmed to fill the item, ducked under voices and
 * faded out at `end`.
 */
export interface MusicItem extends TimelineItemBase {
  kind: "music";
  file: string;
  /** 0..2 */
  volume: number;
}

/** Slow motion of picture and sound over the item (lengthens the output). */
export interface SlowmoItem extends TimelineItemBase {
  kind: "slowmo";
  /** 0.25..0.9, playback speed. */
  rate: number;
}

export type VoiceFx = "earrape" | "bass" | "chipmunk" | "deep" | "echo" | "robot";
/** Distortion of the clip's own audio over the item. */
export interface VoiceItem extends TimelineItemBase {
  kind: "voice";
  preset: VoiceFx;
  /** 0..2, gain of the distorted voice (1 = the preset as designed). The clip's own audio is muted under it. */
  volume: number;
}

export type TimelineItem =
  | ZoomItem
  | ShakeItem
  | FlashItem
  | LookItem
  | OverlayItem
  | SoundItem
  | VoiceItem
  | MusicItem
  | SlowmoItem;
export type TimelineItemKind = TimelineItem["kind"];

export interface ClipTimeline {
  items: TimelineItem[];
  /**
   * Hook replay: this range of the finished clip (effects and captions included) plays first, then the clip from
   * its start. Source times inside the clip, 0.5..4 s long. Null = none.
   */
  teaser: { start: number; end: number } | null;
  /**
   * Story plan (Advanced mode): when present and non-empty, the output plays these source ranges in this order instead
   * of the clip from start to end, and `teaser` is ignored. Absent on clips without a plan.
   */
  beats?: Beat[];
}

export const MUSIC_MOODS = ["sneaky", "sad", "chase", "epic", "funny", "calm"] as const;
export type MusicMood = (typeof MUSIC_MOODS)[number];

export const BEAT_ROLES = ["cold_open", "setup", "build", "payoff", "reaction", "outro"] as const;
export type BeatRole = (typeof BEAT_ROLES)[number];
export const BEAT_FEELINGS = ["shock", "mischief", "regret", "danger", "doom", "hype", "funny", "calm"] as const;
export type BeatFeeling = (typeof BEAT_FEELINGS)[number];
/** Closed list of treatments the planner may pick; a compiler turns each into ordinary timeline items. */
export const BEAT_TREATMENTS = [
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
export type BeatTreatment = (typeof BEAT_TREATMENTS)[number];

/** One story beat: a source range with one feeling and one treatment. Source times inside the clip; no overlaps. */
export interface Beat {
  id: string;
  start: number;
  end: number;
  role: BeatRole;
  feeling: BeatFeeling;
  treatment: BeatTreatment;
}

export type ReviewCritic = "story" | "captions" | "technical" | "qa";
export interface ReviewFault {
  critic: ReviewCritic;
  /** Output seconds, when the fault has a place. */
  time: number | null;
  detail: string;
}

/** Result of the Advanced review loop (plan, build, check, critics, judge). */
export interface ClipReview {
  status: "passed" | "needs-review";
  rounds: number;
  /** Model calls spent (planner + critics + judge), so cost is visible. */
  modelCalls: number;
  /** Faults of the last round; empty when passed. */
  faults: ReviewFault[];
  /** Faults critics found that no edit lever can fix (informational; never sent to the planner, never block a pass). */
  unfixable?: ReviewFault[];
  reviewedAt: string;
  /** Render the verdict is about (ClipRender.renderedAt). */
  renderedAt: string;
}

export type PostPlatform = "youtube" | "instagram" | "tiktok";
export interface ClipPost {
  platform: PostPlatform;
  status: "uploading" | "posted" | "draft" | "error";
  /** Platform id of the video and a link to it when known. */
  remoteId?: string;
  url?: string;
  /** Visibility the platform reports (YouTube may force "private" for unverified API projects). */
  privacy?: string;
  error?: string;
  postedAt: string;
  /** Render that was uploaded. */
  renderedAt: string;
}

/** Frozen template: assign `structuredClone(EMPTY_TIMELINE)`, never the object itself (a shared `items` would leak). */
export const EMPTY_TIMELINE: ClipTimeline = Object.freeze({
  items: Object.freeze([]) as unknown as TimelineItem[],
  teaser: null,
});

// ---------------------------------------------------------------------------------------------
// Media library: user uploads shared by every project (workspace/library).
// ---------------------------------------------------------------------------------------------

export type LibraryKind = "sound" | "sticker" | "video";

export interface LibraryItem {
  /** Basename in the library directory: 32 hex + extension. */
  file: string;
  kind: LibraryKind;
  /** User-facing name, 1..80 chars; the AI edit picks sounds and stickers by it ("vine boom", "bruh"). */
  name: string;
  /** Seconds (sound, video); null for stickers. */
  duration: number | null;
  /** Pixels (sticker, video); null for sounds. */
  width: number | null;
  height: number | null;
  addedAt: string;
  /** Music mood of a sound (Advanced story plan picks music beds by it); absent = not music. */
  mood?: MusicMood;
}

export type StageId = "download" | "transcribe" | "highlights" | "webcam";
export const STAGE_ORDER: StageId[] = ["download", "transcribe", "highlights", "webcam"];
export type StageStatus = "pending" | "running" | "done" | "error";

export interface StageState {
  status: StageStatus;
  /** 0..1 */
  progress: number;
  message?: string;
  error?: string;
}

export interface ProjectOptions {
  /** Whisper language code or "auto". */
  language: string;
  /**
   * How many clips to propose. null = automatic: the engine decides from the content how many
   * moments are worth posting (a long stream yields more, a dull one fewer). A number is a target.
   */
  clipCount: number | null;
  /** Clip length bounds in seconds. */
  minDuration: number;
  maxDuration: number;
}

export type HighlightEngine = "heuristic" | "llm";

export interface Project {
  id: string;
  createdAt: string;
  updatedAt: string;
  /** YouTube URL or local file path the project was created from. */
  input: string;
  options: ProjectOptions;
  /** Null until the download stage finishes. */
  source: SourceMeta | null;
  stages: Record<StageId, StageState>;
  webcam: Webcam;
  /** Settings given to newly created clips. */
  defaults: ClipSettings;
  clips: Clip[];
  /** Which engine produced the current non-manual clips. */
  highlightEngine: HighlightEngine | null;
  /** Non-fatal problems to show the user (e.g. "LLM call failed, used heuristics"). */
  warnings: string[];
}

export const DEFAULT_OPTIONS: ProjectOptions = {
  language: "auto",
  clipCount: null,
  minDuration: 20,
  maxDuration: 60,
};

export const DEFAULT_CLIP_SETTINGS: ClipSettings = {
  layout: "split",
  focusX: 0.5,
  custom: null,
  subtitles: true,
  captionStyle: "pop",
  captionY: 0.7,
  watermarks: [],
  intro: null,
  outro: null,
};

export const DEFAULT_THUMBNAIL: ClipThumbnail = {
  time: null,
  text: null,
  style: "impact",
  textY: 0.72,
};

/** Output format of every rendered short. */
export const OUTPUT_SIZE: Size = { width: 1080, height: 1920 };
