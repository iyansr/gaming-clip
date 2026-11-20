/**
 * Instagram Reels (Instagram API with Facebook Login): create a resumable container, send the file to
 * rupload.facebook.com, wait until the container is FINISHED, publish it.
 * https://developers.facebook.com/docs/instagram-platform/content-publishing
 * https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
 *
 * Needs an Instagram professional account linked to a Facebook Page; the file must be H.264/AAC MP4 (the render is).
 */
import { stat } from "node:fs/promises";

import type { Clip } from "../../shared/types";
import { call, type Credentials, GRAPH_VERSION, HttpError, hosts, sleep, tuning } from "../accounts";
import type { UploadInput, UploadResult } from "../post";

const CAPTION_MAX = 2200;

export function instagramCaption(clip: Clip): string {
  const text = (clip.social?.instagram.caption ?? clip.title).trim();
  return text.length > CAPTION_MAX ? text.slice(0, CAPTION_MAX).trimEnd() : text;
}

interface ContainerStatus {
  status_code?: string;
  status?: string;
}

/** Sends the video to the container's upload address; a network error or a 5xx restarts the upload (offset 0). */
async function sendFile(
  uploadUrl: string,
  file: string,
  size: number,
  token: string,
  signal?: AbortSignal,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) {
      if (attempt > tuning.retries) throw new Error("Instagram upload: the connection kept failing, giving up");
      await sleep(tuning.retryDelayMs * 2 ** (attempt - 1), signal);
    }
    try {
      const response = await fetch(uploadUrl, {
        method: "POST",
        headers: { Authorization: `OAuth ${token}`, offset: "0", file_size: String(size) },
        body: Bun.file(file),
        signal,
      });
      const body = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        debug_info?: { message?: string };
        error?: { message?: string };
      };
      if (response.ok && body.success !== false) return;
      if (response.status >= 500) continue;
      const detail = body.error?.message ?? body.debug_info?.message ?? response.statusText;
      throw new HttpError(`Instagram upload: HTTP ${response.status}: ${detail}`.slice(0, 400), response.status);
    } catch (error) {
      if (signal?.aborted || error instanceof HttpError) throw error;
      // network error: retry
    }
  }
}

export async function uploadToInstagram(input: UploadInput, credentials: Credentials): Promise<UploadResult> {
  const { clip, file, signal } = input;
  const { accessToken, igUserId } = credentials;
  if (!igUserId) throw new Error("Instagram: the saved login has no Instagram account id. Connect the account again");
  const size = (await stat(file)).size;
  const graph = `${hosts.graph}/${GRAPH_VERSION}`;
  const auth = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };

  const container = (await (
    await call(
      "Instagram upload",
      `${graph}/${igUserId}/media`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ media_type: "REELS", upload_type: "resumable", caption: instagramCaption(clip) }),
      },
      signal,
    )
  ).json()) as { id?: string; uri?: string };
  if (!container.id) throw new Error("Instagram upload: the answer carried no container id");

  await sendFile(
    container.uri || `${hosts.rupload}/ig-api-upload/${GRAPH_VERSION}/${container.id}`,
    file,
    size,
    accessToken,
    signal,
  );

  // Meta advises polling about once a minute for up to 5 minutes; a Reel usually finishes sooner, so the pace is
  // shorter but the wait is not.
  const deadline = Date.now() + tuning.pollTimeoutMs;
  for (;;) {
    const state = (await (
      await call(
        "Instagram processing",
        `${graph}/${container.id}?fields=status_code,status`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
        signal,
      )
    ).json()) as ContainerStatus;
    if (state.status_code === "FINISHED") break;
    if (state.status_code === "ERROR" || state.status_code === "EXPIRED") {
      throw new Error(
        `Instagram could not process the video (${state.status_code}${state.status ? `: ${state.status}` : ""})`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error("Instagram is still processing the video after the wait limit. It was not published");
    }
    await sleep(tuning.pollMs, signal);
  }

  const published = (await (
    await call(
      "Instagram publish",
      `${graph}/${igUserId}/media_publish`,
      { method: "POST", headers: auth, body: JSON.stringify({ creation_id: container.id }) },
      signal,
    )
  ).json()) as { id?: string };
  if (!published.id) throw new Error("Instagram publish: the answer carried no media id");

  // The link is a convenience: a failed lookup must not turn a published Reel into an error.
  let url: string | undefined;
  try {
    const media = (await (
      await call(
        "Instagram link",
        `${graph}/${published.id}?fields=permalink`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
        signal,
      )
    ).json()) as { permalink?: string };
    url = media.permalink;
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return { status: "posted", remoteId: published.id, ...(url ? { url } : {}) };
}
