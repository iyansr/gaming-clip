import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { Clip, PostPlatform, Project, ProjectOptions, StageId } from "../shared/types";
import { accountStatus } from "./accounts";
import { projectPaths } from "./config";
import { removeOutputs, renderProjectClip, resetStages, runPipeline, type PipelineOptions } from "./pipeline";
import { postBlocker, postClip } from "./post";
import { reviewClip } from "./review";
import { getSettings } from "./settings";
import {
  busyElsewhere,
  clearBusy,
  ConflictError,
  getProject,
  listProjects,
  markBusy,
  NotFoundError,
  updateProject,
} from "./store";

type JobKind = "pipeline" | "render" | "review" | "post";

interface Job {
  projectId: string;
  kind: JobKind;
  clipId?: string;
  controller: AbortController;
  run: (signal: AbortSignal) => Promise<unknown>;
  /** Undoes state written when the job was queued, for a job cancelled before it ever started. */
  onCancel?: () => Promise<void> | void;
  /** Resolves (never rejects) when the job has finished, been cancelled while queued, or been aborted. */
  settled: Promise<void>;
  settle: () => void;
}

/**
 * FIFO queue. Renders run up to `renderJobs` (Settings) at a time, read when a job starts so a change applies to newly
 * started jobs (ffmpeg already uses several cores, so a few overlapping encodes mostly hide the single-threaded
 * caption/canvas work). A pipeline job (download, whisper) runs alone.
 */
const queue: Job[] = [];
const running = new Set<Job>();

function createJob(
  projectId: string,
  kind: JobKind,
  run: Job["run"],
  clipId?: string,
  onCancel?: Job["onCancel"],
): Job {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    projectId,
    kind,
    clipId,
    controller: new AbortController(),
    run,
    onCancel,
    settled: promise,
    settle: resolve,
  };
}

async function execute(job: Job): Promise<void> {
  try {
    await job.run(job.controller.signal);
  } catch (error) {
    // Failures are already recorded in project.json by the pipeline / renderer; cancellations are expected.
    if (!job.controller.signal.aborted) {
      console.error(
        `${job.kind} job for project ${job.projectId} failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  } finally {
    running.delete(job);
    job.settle();
    pump();
  }
}

/** Jobs that must run alone: the pipeline (download, whisper) and the review (plans and renders the clip itself). */
const runsAlone = (job: Job) => job.kind === "pipeline" || job.kind === "review";

function pump(): void {
  for (let next = queue[0]; next; next = queue[0]) {
    const alone = runsAlone(next);
    const exclusive = [...running].some(runsAlone);
    if (exclusive || (alone ? running.size > 0 : running.size >= getSettings().values.renderJobs)) return;
    queue.shift();
    running.add(next);
    void execute(next);
  }
}

function push(job: Job): Promise<void> {
  queue.push(job);
  pump();
  return job.settled;
}

/** Projects whose pipeline was accepted but is not in the queue yet (still awaiting its first write). */
const reservedPipelines = new Set<string>();

/** `project:clip:platform` of uploads between the conflict check and the job reaching the queue (double clicks). */
const reservedPosts = new Set<string>();

/** `project:clip` of reviews between the conflict check and the job reaching the queue (double clicks). */
const reservedReviews = new Set<string>();

export function isPipelineActive(projectId: string): boolean {
  return (
    reservedPipelines.has(projectId) ||
    [...running, ...queue].some((job) => job.projectId === projectId && job.kind === "pipeline")
  );
}

/**
 * Queues the pipeline for a project, optionally replacing its options in the same write. The returned project
 * already shows the stages that will re-run as pending; `done` resolves when the job is finished and never rejects.
 * Throws ConflictError (changing nothing) when the project's pipeline is already queued or running.
 */
export async function enqueuePipeline(
  projectId: string,
  opts: PipelineOptions = {},
  options?: ProjectOptions,
): Promise<{ project: Project; done: Promise<void> }> {
  // Reserve before the first await: two simultaneous requests must not both pass the check.
  if (isPipelineActive(projectId)) throw new ConflictError("This project's pipeline is already queued or running");
  reservedPipelines.add(projectId);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await markBusy(projectId);
    const project = await updateProject(projectId, (p) => {
      if (options) p.options = options;
      resetStages(p, opts.from);
    });
    const job = createJob(projectId, "pipeline", (signal) => runPipeline(projectId, opts, signal));
    const done = push(job);
    void done.then(release);
    return { project, done };
  } catch (error) {
    await release?.();
    throw error;
  } finally {
    reservedPipelines.delete(projectId);
  }
}

/**
 * Why editing or removing the clip must wait, or null. A review plans and renders over the clip (it rewrites the
 * timeline and replaces the render file), and an upload reads the file: changing either underneath them breaks
 * both. Persisted markers cover another process, the sets cover jobs of this one.
 */
export function clipJobBlocker(projectId: string, clip: Clip): string | null {
  if (clip.reviewJob?.status === "queued" || clip.reviewJob?.status === "running") {
    return `A review is queued or running for clip ${clip.id}: wait for it to finish`;
  }
  const uploadJob = [...running, ...queue].some(
    (job) => job.kind === "post" && job.projectId === projectId && job.clipId === clip.id,
  );
  if (uploadJob || (clip.posts ?? []).some((post) => post.status === "uploading")) {
    return `An upload is running for clip ${clip.id}: wait for it to finish`;
  }
  const prefix = `${projectId}:${clip.id}:`;
  if ([...reservedPosts].some((key) => key.startsWith(prefix))) {
    return `An upload is starting for clip ${clip.id}: try again in a moment`;
  }
  if (reservedReviews.has(`${projectId}:${clip.id}`)) {
    return `A review is starting for clip ${clip.id}: try again in a moment`;
  }
  return null;
}

/**
 * Marks the clips queued right away and adds one queue entry per clip. Clips that are already queued/rendering are
 * skipped: the check and the mark are one atomic project update, so a double request never queues a clip twice.
 * A clip a review or an upload is working on is refused: the new render would delete the file they read.
 */
export async function enqueueRender(projectId: string, clipIds: string[]): Promise<Project> {
  const queued: string[] = [];
  const replaced: (string | undefined)[] = [];
  const release = await markBusy(projectId);
  let project: Project;
  try {
    project = await updateProject(projectId, (p) => {
      if (!p.source) throw new ConflictError("The source video is not downloaded yet");
      for (const clipId of new Set(clipIds)) {
        const clip = p.clips.find((candidate) => candidate.id === clipId);
        if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
        const blocker = clipJobBlocker(projectId, clip);
        if (blocker) throw new ConflictError(blocker);
        if (clip.render.status === "queued" || clip.render.status === "rendering") continue;
        replaced.push(clip.render.file);
        clip.render = { status: "queued", progress: 0 };
        queued.push(clipId);
      }
    });
    await removeOutputs(projectId, replaced);
  } catch (error) {
    await release();
    throw error;
  }
  const jobs = queued.map((clipId) =>
    push(createJob(projectId, "render", (signal) => renderProjectClip(projectId, clipId, signal), clipId)),
  );
  void Promise.all(jobs).then(release);
  return project;
}

/** Sets or clears `clip.reviewJob`; a project deleted in the meantime is not an error for the job. */
async function setReviewJob(
  projectId: string,
  clipId: string,
  state: { status: "queued" | "running" | "error"; round?: number; error?: string } | undefined,
): Promise<void> {
  await updateProject(projectId, (project) => {
    const clip = project.clips.find((candidate) => candidate.id === clipId);
    if (!clip) return;
    if (state === undefined) delete clip.reviewJob;
    else clip.reviewJob = state;
  }).catch((error: unknown) => {
    if (!(error instanceof NotFoundError)) throw error;
  });
}

/**
 * Queues the review loop for one clip. The returned project already shows `reviewJob: {status: "queued"}`; the job
 * moves it to `running` (with the round), clears it on success or cancel, and records `error` on failure. Throws
 * ConflictError when a review of the clip is already queued or running.
 */
export async function enqueueReview(projectId: string, clipId: string): Promise<Project> {
  const reservation = `${projectId}:${clipId}`;
  const busy =
    reservedReviews.has(reservation) ||
    [...running, ...queue].some((job) => job.kind === "review" && job.projectId === projectId && job.clipId === clipId);
  if (busy) throw new ConflictError("This clip is already being reviewed");
  reservedReviews.add(reservation);
  let project: Project;
  try {
    project = await updateProject(projectId, (draft) => {
      const clip = draft.clips.find((candidate) => candidate.id === clipId);
      if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
      // The review plans and renders too; a queued render would replace what it works on.
      if (clip.render.status === "queued" || clip.render.status === "rendering") {
        throw new ConflictError(`Clip ${clipId} is rendering: wait for the render to finish before reviewing`);
      }
      clip.reviewJob = { status: "queued" };
    });
  } catch (error) {
    reservedReviews.delete(reservation);
    throw error;
  }

  const release = () => {
    reservedReviews.delete(reservation);
    return setReviewJob(projectId, clipId, undefined);
  };
  const queued = push(
    createJob(
      projectId,
      "review",
      async (signal) => {
        try {
          await setReviewJob(projectId, clipId, { status: "running" });
          await reviewClip(projectId, clipId, { signal });
          await setReviewJob(projectId, clipId, undefined);
        } catch (error) {
          // A cancelled review is not a failure: drop the marker instead of showing an error.
          const state = signal.aborted
            ? undefined
            : { status: "error" as const, error: error instanceof Error ? error.message : String(error) };
          await setReviewJob(projectId, clipId, state).catch(() => {});
          throw error;
        } finally {
          reservedReviews.delete(reservation);
        }
      },
      clipId,
      release,
    ),
  );
  // `settled` only resolves today; this keeps a future rejection from leaving "running" behind.
  void queued.catch(async (error: unknown) => {
    reservedReviews.delete(reservation);
    await setReviewJob(projectId, clipId, {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => {});
  });
  return project;
}

/**
 * The optimistic "uploading" entry of an enqueue: cancelled before it started → removed, refused before `postClip`
 * wrote anything (busy project, missing file, ...) → recorded as an error. Both are no-ops once postClip replaced
 * the entry with its own attempt.
 */
async function settleQueuedPost(
  projectId: string,
  clipId: string,
  platform: PostPlatform,
  attemptAt: string,
  error?: string,
): Promise<void> {
  await updateProject(projectId, (project) => {
    const clip = project.clips.find((candidate) => candidate.id === clipId);
    if (!clip?.posts) return;
    const entry = clip.posts.find(
      (post) => post.platform === platform && post.postedAt === attemptAt && post.status === "uploading",
    );
    if (!entry) return;
    if (error === undefined) {
      const kept = clip.posts.filter((post) => post !== entry);
      if (kept.length === 0) delete clip.posts;
      else clip.posts = kept;
    } else {
      entry.status = "error";
      entry.error = error;
      entry.postedAt = new Date().toISOString();
    }
  }).catch((updateError: unknown) => {
    // The project may have been deleted right after the cancel.
    if (!(updateError instanceof NotFoundError)) throw updateError;
  });
}

/**
 * Queues one upload. Everything that can be refused without the network is checked here, so the caller gets a 409
 * instead of a job that fails a moment later: the clip must be rendered, reviewed for that render, and the account
 * connected. The returned project already shows the `uploading` entry; `postClip` replaces it with the outcome.
 */
export async function enqueuePost(projectId: string, clipId: string, platform: PostPlatform): Promise<Project> {
  const current = await getProject(projectId);
  const clip = current.clips.find((candidate) => candidate.id === clipId);
  if (!clip) throw new NotFoundError(`Clip not found: ${clipId}`);
  const blocker = postBlocker(clip, platform);
  if (blocker) throw new ConflictError(blocker);
  if (!accountStatus()[platform].connected) {
    throw new ConflictError(`${platform} is not connected. Connect the account in Settings first`);
  }
  const reservation = `${projectId}:${clipId}:${platform}`;
  const busy =
    reservedPosts.has(reservation) ||
    [...running, ...queue].some((job) => job.kind === "post" && job.projectId === projectId && job.clipId === clipId);
  if (busy) throw new ConflictError("An upload is already running for this clip");

  const attemptAt = new Date().toISOString();
  const renderedAt = clip.render.renderedAt as string;
  reservedPosts.add(reservation);
  let project: Project;
  try {
    project = await updateProject(projectId, (draft) => {
      const target = draft.clips.find((candidate) => candidate.id === clipId);
      if (!target) throw new NotFoundError(`Clip not found: ${clipId}`);
      target.posts = [...(target.posts ?? []), { platform, status: "uploading", postedAt: attemptAt, renderedAt }];
    });
  } catch (error) {
    reservedPosts.delete(reservation);
    throw error;
  }

  const release = () => {
    reservedPosts.delete(reservation);
    return settleQueuedPost(projectId, clipId, platform, attemptAt);
  };
  const queued = push(
    createJob(
      projectId,
      "post",
      async (signal) => {
        try {
          await postClip(projectId, clipId, platform, signal);
        } catch (error) {
          // postClip records its own failures; this only covers a refusal before its first write.
          const message = error instanceof Error ? error.message : String(error);
          await settleQueuedPost(projectId, clipId, platform, attemptAt, message).catch(() => {});
          throw error;
        } finally {
          reservedPosts.delete(reservation);
        }
      },
      clipId,
      release,
    ),
  );
  // `settled` only resolves today; this keeps a future rejection from leaving "uploading" behind.
  void queued.catch(async (error: unknown) => {
    reservedPosts.delete(reservation);
    await settleQueuedPost(
      projectId,
      clipId,
      platform,
      attemptAt,
      error instanceof Error ? error.message : String(error),
    ).catch(() => {});
  });
  return project;
}

/** Removes queued jobs of a project from the queue and aborts its running job, waiting until it has stopped. */
async function cancelJobs(projectId: string, kinds: JobKind[]): Promise<Job[]> {
  const matches = (job: Job) => job.projectId === projectId && kinds.includes(job.kind);
  const cancelledQueued = queue.filter(matches);
  for (const job of cancelledQueued) {
    queue.splice(queue.indexOf(job), 1);
    job.controller.abort();
    job.settle();
  }
  const active = [...running].filter(matches);
  for (const job of active) job.controller.abort();
  await Promise.all(active.map((job) => job.settled));
  // A queued job never ran, so nothing else undoes the state its enqueue wrote.
  await Promise.all(cancelledQueued.map(async (job) => job.onCancel?.()));
  return cancelledQueued;
}

/** Queued and running render jobs of the project; their clips go back to idle. */
export async function cancelRenders(projectId: string): Promise<void> {
  const cancelled = await cancelJobs(projectId, ["render"]);
  const clipIds = new Set(cancelled.map((job) => job.clipId));
  if (clipIds.size === 0) return;
  await updateProject(projectId, (p) => {
    for (const clip of p.clips) {
      if (clipIds.has(clip.id) && clip.render.status === "queued") clip.render = { status: "idle", progress: 0 };
    }
  }).catch((error) => {
    // The project may have been deleted right after the cancel.
    if (!(error instanceof NotFoundError)) throw error;
  });
}

/** Queued and running review jobs of the project. */
export async function cancelReviews(projectId: string): Promise<void> {
  await cancelJobs(projectId, ["review"]);
}

/** Queued and running uploads of the project; a queued one loses its "uploading" entry, a running one records "Upload cancelled". */
export async function cancelPosts(projectId: string): Promise<void> {
  await cancelJobs(projectId, ["post"]);
}

/** Every queued and running job of the project. */
export async function cancelProject(projectId: string): Promise<void> {
  await cancelJobs(projectId, ["pipeline", "render", "review", "post"]);
}

/** Graceful shutdown: aborts the running job (killing its ffmpeg/whisper child) and drops everything queued. */
export async function cancelAll(): Promise<void> {
  const projectIds = new Set([...running, ...queue].map((job) => job.projectId));
  await Promise.all([...projectIds].map(cancelProject));
}

/**
 * Called at server start: anything left marked running/queued is a leftover of a crash, unless the project's `.busy`
 * marker names another live process (a CLI render, another server), whose work must not be touched.
 * Runs once per OS process: `bun --hot` re-runs the entry (and this function) on every file change in the same
 * process, where jobs are still alive and their `.busy` marker holds this very pid.
 */
const RECOVERY_FLAG = "__gclipRecoveryDone";
const recoveryGlobal = globalThis as typeof globalThis & { [RECOVERY_FLAG]?: boolean };

export async function recoverInterrupted(): Promise<void> {
  if (recoveryGlobal[RECOVERY_FLAG]) return;
  recoveryGlobal[RECOVERY_FLAG] = true;
  for (const project of await listProjects()) {
    if (busyElsewhere(project.id)) continue;
    const stagesRunning = Object.values(project.stages).some((stage) => stage.status === "running");
    const clipsBusy = project.clips.some(
      (clip) => clip.render.status === "queued" || clip.render.status === "rendering",
    );
    // An upload of the killed process left its "uploading" entry; postClip would replace it on the next attempt
    // anyway, but until then the UI must not claim an upload is still running.
    const postsUploading = project.clips.some((clip) => (clip.posts ?? []).some((post) => post.status === "uploading"));
    const reviewsPending = project.clips.some(
      (clip) => clip.reviewJob?.status === "queued" || clip.reviewJob?.status === "running",
    );
    if (clipsBusy) {
      // Partial renders from the killed process are never renamed into place.
      const { clipsDir } = projectPaths(project.id);
      for (const name of await readdir(clipsDir).catch(() => [] as string[])) {
        if (name.startsWith(".") && name.endsWith(".partial.mp4")) await rm(join(clipsDir, name), { force: true });
      }
    }
    await clearBusy(project.id);
    if (!stagesRunning && !clipsBusy && !postsUploading && !reviewsPending) continue;
    await updateProject(project.id, (p) => {
      for (const stage of Object.keys(p.stages) as StageId[]) {
        const state = p.stages[stage];
        if (state.status === "running")
          p.stages[stage] = { status: "error", progress: state.progress, error: "Interrupted by restart" };
      }
      for (const clip of p.clips) {
        if (clip.render.status === "queued" || clip.render.status === "rendering")
          clip.render = { status: "idle", progress: 0 };
        for (const post of clip.posts ?? []) {
          if (post.status === "uploading") {
            post.status = "error";
            post.error = "Interrupted by restart";
          }
        }
        if (clip.reviewJob?.status === "queued" || clip.reviewJob?.status === "running") {
          clip.reviewJob = { status: "error", error: "Interrupted by restart" };
        }
      }
    });
  }
}
