import { ClipboardList, Loader2, Send, ShieldCheck } from "lucide-react";
import { useId, useState } from "react";

import type { Clip, PostPlatform, Project } from "../../shared/types";
import { api, PLATFORM_LABELS, POST_PLATFORMS, type AccountsResponse } from "../lib/api";
import { clipJobBusy, useAccounts } from "../lib/hooks";
import { useToast } from "../lib/toast";
import { useSettings } from "./SettingsDialog";
import { Button } from "./ui";

/**
 * What the critics cannot do. A copy of REVIEW_LIMITS in src/core/review.ts (the web bundle cannot import server
 * code): a verdict of "passed" is not a promise about these parts.
 */
const REVIEW_LIMITS =
  "The critics see sampled pictures, the words as spoken and measured numbers. They cannot hear the mix (music, " +
  "effects and voice levels) or see motion between the sampled frames, and a picture grid cannot show a one-frame " +
  "defect. Only the measured quality checks cover those.";
const REVIEW_COST = "Cost: up to 4 model calls per round, 3 rounds.";

/**
 * Why the clip cannot go to `platform` right now, or null. Mirrors `postBlocker` and the account check of
 * src/core/post.ts so the button can say why it is off; the server stays the authority.
 */
export function postBlocker(
  clip: Clip,
  platform: PostPlatform,
  accounts: AccountsResponse["accounts"] | null,
): string | null {
  const render = clip.render;
  if (render.status !== "done" || !render.file || !render.renderedAt) {
    return "Render the clip first: only a finished render can be posted";
  }
  if (!clip.review || clip.review.status !== "passed") {
    return "Only clips that passed the review can be posted. Run the review first";
  }
  if (clip.review.renderedAt !== render.renderedAt) {
    return "The clip was rendered again after its review. Run the review again before posting";
  }
  const ofThisRender = (clip.posts ?? []).filter((p) => p.platform === platform && p.renderedAt === render.renderedAt);
  if (ofThisRender.some((p) => p.status === "posted" || p.status === "draft")) {
    return "This render is already posted there. Render the clip again to post a new version";
  }
  if (ofThisRender.some((p) => p.status === "uploading")) return "An upload is already running";
  if (accounts && !accounts[platform].connected) {
    return "Not connected. Connect the account in Settings, under Accounts";
  }
  return null;
}

interface Props {
  project: Project;
  clip: Clip;
  /** Saves the edits still waiting in the editor, so the server plans from the timeline the user sees. */
  flushAll: () => Promise<void>;
  applyProject: (project: Project) => void;
}

/**
 * Advanced mode actions of one clip: plan the story, run the review, post to an account. Renders nothing while
 * Advanced mode is off. The review and upload state comes from the clip (`reviewJob`, `posts`), so it survives a reload.
 */
export function ClipAdvancedActions({ project, clip, flushAll, applyProject }: Props) {
  const { settings } = useSettings();
  const values = settings?.values;
  const advanced = values?.advancedMode ?? false;
  const toast = useToast();
  const { data: accountData } = useAccounts(advanced);
  const accounts = accountData?.accounts ?? null;
  const labelId = useId();
  const [planning, setPlanning] = useState(false);
  const [starting, setStarting] = useState<PostPlatform | "review" | null>(null);
  const [cancelling, setCancelling] = useState<"review" | "post" | null>(null);

  if (!advanced || !values) return null;

  // Features that call the AI also need an AI mode (src/core/settings.ts advancedOn).
  const aiOn = values.aiMode !== "off";
  const planOn = values.advStoryPlan && aiOn;
  const reviewOn = values.advReview && aiOn;

  const rendering = clip.render.status === "queued" || clip.render.status === "rendering";
  const jobBusy = clipJobBusy(clip);
  const job = clip.reviewJob;
  const reviewing = job?.status === "queued" || job?.status === "running";
  // Notes of the verdict about the current render; they never block a pass.
  const notes = clip.review && clip.review.renderedAt === clip.render.renderedAt ? (clip.review.unfixable ?? []) : [];
  const reviewError = job?.status === "error" ? (job.error ?? "unknown error") : null;
  const uploading = (clip.posts ?? []).some((p) => p.status === "uploading" && p.renderedAt === clip.render.renderedAt);
  const rendered = clip.render.status === "done" && Boolean(clip.render.file && clip.render.renderedAt);

  const reviewBlocker = rendering
    ? "Wait for the render to finish"
    : jobBusy
      ? jobBusy
      : !rendered
        ? "Render the clip first: the review judges the finished video"
        : reviewing
          ? "A review of this clip is running"
          : null;

  const plan = async () => {
    const t = clip.timeline;
    const hasWork = t.items.length > 0 || t.teaser !== null || (t.beats?.length ?? 0) > 0;
    if (hasWork && !window.confirm("Replace the current timeline (items, teaser and beats) with a new story plan?")) {
      return;
    }
    setPlanning(true);
    try {
      await flushAll();
      applyProject(await api.planClip(project.id, clip.id));
      toast.info("Story planned. The timeline now holds its beats.");
    } catch (e) {
      toast.error(e);
    } finally {
      setPlanning(false);
    }
  };

  const review = async () => {
    setStarting("review");
    try {
      applyProject(await api.reviewClip(project.id, clip.id));
      toast.info("Review started. The verdict shows on the clip when it is done.");
    } catch (e) {
      toast.error(e);
    } finally {
      setStarting(null);
    }
  };

  const cancel = async (what: "review" | "post") => {
    setCancelling(what);
    try {
      applyProject(await (what === "review" ? api.cancelReview(project.id) : api.cancelPost(project.id)));
    } catch (e) {
      toast.error(e);
    } finally {
      setCancelling(null);
    }
  };

  const post = async (platform: PostPlatform) => {
    setStarting(platform);
    try {
      applyProject(await api.postClip(project.id, clip.id, platform));
      toast.info(`Uploading to ${PLATFORM_LABELS[platform]}. The result shows on the clip.`);
    } catch (e) {
      toast.error(e);
    } finally {
      setStarting(null);
    }
  };

  // Why each platform is off, grouped so one shared reason is said once (disabled buttons cannot be focused, so the
  // reason must be text on the page and not only a tooltip).
  const blockers = POST_PLATFORMS.map((platform) => ({
    platform,
    reason: jobBusy ?? postBlocker(clip, platform, accounts),
  }));
  const reasons = new Map<string, PostPlatform[]>();
  for (const { platform, reason } of blockers) {
    if (reason) reasons.set(reason, [...(reasons.get(reason) ?? []), platform]);
  }

  return (
    <div
      role="group"
      aria-labelledby={labelId}
      className="flex basis-full flex-col gap-1.5 border-t border-zinc-800 pt-2"
      data-testid="advanced-actions"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span id={labelId} className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">
          Advanced
        </span>
        {planOn && (
          <Button
            small
            onClick={() => void plan()}
            disabled={rendering || jobBusy !== null || planning}
            title={
              rendering
                ? "Wait for the render to finish"
                : (jobBusy ??
                  "The AI plans the clip as story beats and replaces the timeline. You can still edit the result.")
            }
          >
            {planning ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <ClipboardList className="size-3.5" aria-hidden />
            )}
            {planning ? "Planning..." : "Plan story"}
          </Button>
        )}
        {reviewOn && (
          <span className="flex items-center gap-1.5">
            <Button
              small
              onClick={() => void review()}
              disabled={reviewBlocker !== null || starting === "review"}
              title={reviewBlocker ?? `Critics judge the finished video. ${REVIEW_COST}`}
            >
              {reviewing || starting === "review" ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <ShieldCheck className="size-3.5" aria-hidden />
              )}
              {reviewing ? (job?.round ? `Reviewing... round ${job.round}` : "Reviewing...") : "Review"}
            </Button>
            {reviewing && (
              <Button small variant="ghost" onClick={() => void cancel("review")} disabled={cancelling === "review"}>
                {cancelling === "review" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                Cancel
              </Button>
            )}
          </span>
        )}
        <span role="group" aria-label="Post to" className="flex items-center gap-1.5">
          <Send className="size-3.5 text-zinc-400" aria-hidden />
          <span className="text-xs text-zinc-400">Post to</span>
          {blockers.map(({ platform, reason }) => (
            <Button
              key={platform}
              small
              onClick={() => void post(platform)}
              disabled={reason !== null || starting === platform}
              title={
                reason
                  ? `${PLATFORM_LABELS[platform]}: ${reason}`
                  : `Upload the finished video to ${PLATFORM_LABELS[platform]}`
              }
            >
              {starting === platform && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {PLATFORM_LABELS[platform]}
            </Button>
          ))}
          {uploading && (
            <Button small variant="ghost" onClick={() => void cancel("post")} disabled={cancelling === "post"}>
              {cancelling === "post" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Cancel upload
            </Button>
          )}
        </span>
      </div>
      {notes.length > 0 && (
        <div className="text-xs text-zinc-500">
          <p>Notes (not fixable by the edit):</p>
          <ul className="list-disc pl-4">
            {notes.map((fault) => (
              <li key={`${fault.critic}-${fault.time}-${fault.detail}`}>
                {fault.critic}
                {fault.time === null ? "" : ` @ ${fault.time.toFixed(1)} s`}: {fault.detail}
              </li>
            ))}
          </ul>
        </div>
      )}
      {reviewError && (
        <p role="alert" className="text-xs text-red-300">
          Review failed: {reviewError}
        </p>
      )}
      {(reviewOn || reasons.size > 0) && (
        <div className="flex flex-col gap-0.5 text-xs text-zinc-400">
          {reviewOn && (
            <p>
              {REVIEW_LIMITS} {REVIEW_COST}
            </p>
          )}
          {[...reasons].map(([reason, platforms]) => (
            <p key={reason}>
              <span className="text-zinc-300">{platforms.map((p) => PLATFORM_LABELS[p]).join(", ")}:</span>{" "}
              {reason.endsWith(".") ? reason : `${reason}.`}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
