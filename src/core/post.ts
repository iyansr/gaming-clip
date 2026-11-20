/**
 * Posting (Advanced mode, phase 6): uploads a reviewed render to a connected account. Only ever runs on an explicit
 * user action (CLI `clip post`, the Post button); nothing in the pipeline calls it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { Clip, ClipPost, PostPlatform, Project } from "../shared/types";
import { accountCredentials, accountStatus, isPostPlatform, PLATFORM_LABELS } from "./accounts";
import { projectPaths } from "./config";
import { uploadToInstagram } from "./post/instagram";
import { uploadToTikTok } from "./post/tiktok";
import { uploadToYouTube } from "./post/youtube";
import { ConflictError, getProject, markBusy, NotFoundError, updateProject, ValidationError } from "./store";

export interface UploadInput {
  /** Absolute path of the rendered MP4. */
  file: string;
  clip: Clip;
  signal?: AbortSignal;
}

export interface UploadResult {
  /** "draft": the platform keeps it for the user to finish (TikTok inbox). */
  status: "posted" | "draft";
  remoteId?: string;
  url?: string;
  /** Visibility the platform reports. */
  privacy?: string;
}

/** `project:clip:platform` of uploads running in this process; an "uploading" entry outside it is a dead leftover. */
const active = new Set<string>();

function findClip(project: Project, clipId: string): Clip {
  const clip = project.clips.find((candidate) => candidate.id === clipId);
  if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
  return clip;
}

/**
 * Why the clip cannot be posted to the platform right now, or null. Checked before any network call so the user gets
 * a clear message instead of a half-started upload.
 */
export function postBlocker(clip: Clip, platform: PostPlatform): string | null {
  const render = clip.render;
  if (render.status !== "done" || !render.file || !render.renderedAt) {
    return "Render the clip first: only a finished render can be posted";
  }
  if (!clip.review || clip.review.status !== "passed") {
    return "Only clips that passed the Advanced review can be posted. Run the review first";
  }
  if (clip.review.renderedAt !== render.renderedAt) {
    return "The clip was rendered again after its review. Run the review again before posting";
  }
  const existing = (clip.posts ?? []).filter(
    (post) => post.platform === platform && post.renderedAt === render.renderedAt,
  );
  if (existing.some((post) => post.status === "posted" || post.status === "draft")) {
    return `This render is already on ${PLATFORM_LABELS[platform]}. Render the clip again to post a new version`;
  }
  return null;
}

/**
 * Uploads the clip's current render to `platform`. Refuses unless the render is done, the review passed for exactly
 * that render and the account is connected. The attempt is recorded on `clip.posts` (uploading, then posted / draft /
 * error); a failure is recorded and rethrown.
 */
export async function postClip(
  projectId: string,
  clipId: string,
  platform: PostPlatform,
  signal?: AbortSignal,
): Promise<Project> {
  if (!isPostPlatform(platform)) throw new ValidationError(`Unknown platform "${String(platform)}"`);
  const label = PLATFORM_LABELS[platform];
  const project = await getProject(projectId);
  const clip = findClip(project, clipId);

  const blocker = postBlocker(clip, platform);
  if (blocker) throw new ConflictError(blocker);
  const key = `${projectId}:${clipId}:${platform}`;
  if (active.has(key)) throw new ConflictError(`An upload to ${label} is already running for this clip`);
  if (!accountStatus()[platform].connected) {
    throw new ConflictError(`${label} is not connected. Connect the account in Settings first`);
  }
  const file = join(projectPaths(projectId).clipsDir, clip.render.file as string);
  if (!existsSync(file)) throw new ConflictError("The rendered file is missing. Render the clip again");
  const renderedAt = clip.render.renderedAt as string;

  active.add(key);
  const release = await markBusy(projectId);
  const attemptAt = new Date().toISOString();
  try {
    await updateProject(projectId, (draft) => {
      const target = findClip(draft, clipId);
      // A failed or abandoned attempt of the same render gives way to the new one.
      const kept = (target.posts ?? []).filter(
        (post) => !(post.platform === platform && post.renderedAt === renderedAt),
      );
      target.posts = [...kept, { platform, status: "uploading", postedAt: attemptAt, renderedAt }];
    });

    let outcome: Pick<ClipPost, "status" | "remoteId" | "url" | "privacy" | "error">;
    try {
      const credentials = await accountCredentials(platform);
      const input: UploadInput = { file, clip, signal };
      const result =
        platform === "youtube"
          ? await uploadToYouTube(input, credentials)
          : platform === "instagram"
            ? await uploadToInstagram(input, credentials)
            : await uploadToTikTok(input, credentials);
      outcome = { ...result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await settle(projectId, clipId, platform, attemptAt, {
        status: "error",
        error: signal?.aborted ? "Upload cancelled" : message,
      });
      throw error;
    }
    return await settle(projectId, clipId, platform, attemptAt, outcome);
  } finally {
    active.delete(key);
    await release();
  }
}

/** Replaces the "uploading" entry of one attempt with its outcome. */
function settle(
  projectId: string,
  clipId: string,
  platform: PostPlatform,
  attemptAt: string,
  outcome: Pick<ClipPost, "status" | "remoteId" | "url" | "privacy" | "error">,
): Promise<Project> {
  return updateProject(projectId, (draft) => {
    const entry = findClip(draft, clipId).posts?.find(
      (post) => post.platform === platform && post.postedAt === attemptAt,
    );
    if (!entry) return;
    Object.assign(entry, outcome, { postedAt: new Date().toISOString() });
    for (const key of ["remoteId", "url", "privacy", "error"] as const) {
      if (entry[key] === undefined) delete entry[key];
    }
  });
}
