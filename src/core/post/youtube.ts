/**
 * YouTube upload: `videos.insert` with the resumable protocol, then the video's reported privacy.
 * https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
 * https://developers.google.com/youtube/v3/docs/videos/insert
 *
 * A vertical video of at most 3 minutes (the 1080x1920 render) shows up as a Short on its own; no flag is needed.
 */
import { stat } from "node:fs/promises";

import type { Clip } from "../../shared/types";
import { call, type Credentials, HttpError, hosts, sleep, tuning } from "../accounts";
import type { UploadInput, UploadResult } from "../post";

/** Category "Gaming". */
const CATEGORY_ID = "20";
const TITLE_MAX = 100;
const DESCRIPTION_MAX_BYTES = 5000;
const TAGS_MAX_CHARS = 400;
/** Upload errors worth resuming (the guide lists these four). */
const RESUMABLE_STATUS = new Set([500, 502, 503, 504]);

/** Text the API accepts: no angle brackets in titles and descriptions. */
const plain = (text: string) => text.replace(/[<>]/g, "").trim();

/** Cuts to a UTF-8 byte budget without splitting a character. */
function clampBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > max) end -= 1;
  return text.slice(0, end).trimEnd();
}

/** Title, description and tags of the upload: the generated Shorts text when the clip has it, else the clip title. */
export function youtubeSnippet(clip: Clip): { title: string; description: string; tags?: string[] } {
  const post = clip.social?.youtube;
  const title =
    plain(post?.title ?? clip.title)
      .replace(/\s+/g, " ")
      .slice(0, TITLE_MAX)
      .trim() || "Clip";
  const description = clampBytes(plain(post?.description ?? ""), DESCRIPTION_MAX_BYTES);
  const tags: string[] = [];
  let used = 0;
  for (const raw of post?.hashtags ?? []) {
    const tag = plain(raw).replace(/^#+/, "");
    if (tag === "" || used + tag.length > TAGS_MAX_CHARS) continue;
    tags.push(tag);
    used += tag.length;
  }
  // The API rejects an empty tags list.
  return { title, description, ...(tags.length > 0 ? { tags } : {}) };
}

/** Uploads the file to the session URL, resuming from the server's byte count after a dropped connection or a 5xx. */
async function sendFile(
  session: string,
  file: string,
  size: number,
  token: string,
  signal?: AbortSignal,
): Promise<Response> {
  const auth = { Authorization: `Bearer ${token}` };
  let offset = 0;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) {
      if (attempt > tuning.retries) throw new Error("YouTube upload: the connection kept failing, giving up");
      await sleep(tuning.retryDelayMs * 2 ** (attempt - 1), signal);
      // Ask how much arrived: an empty PUT with `bytes */total`.
      try {
        const status = await fetch(session, {
          method: "PUT",
          headers: { ...auth, "Content-Range": `bytes */${size}`, "Content-Length": "0" },
          // 308 means "resume incomplete" here, not a redirect.
          redirect: "manual",
          signal,
        });
        if (status.status === 200 || status.status === 201) return status;
        if (status.status === 404) throw new HttpError("YouTube upload: the upload session expired", 404);
        if (status.status === 308) {
          const received = /bytes=0-(\d+)/.exec(status.headers.get("Range") ?? "");
          offset = received ? Number(received[1]) + 1 : 0;
        } else if (!RESUMABLE_STATUS.has(status.status)) {
          throw new HttpError(`YouTube upload: HTTP ${status.status} while checking progress`, status.status);
        }
      } catch (error) {
        if (signal?.aborted || error instanceof HttpError) throw error;
        continue; // still offline: wait and ask again
      }
    }
    try {
      const rest = Bun.file(file).slice(offset, size);
      const response = await fetch(session, {
        method: "PUT",
        headers: {
          ...auth,
          "Content-Type": "video/mp4",
          ...(offset > 0 ? { "Content-Range": `bytes ${offset}-${size - 1}/${size}` } : {}),
        },
        body: rest,
        signal,
      });
      if (response.ok) return response;
      if (!RESUMABLE_STATUS.has(response.status)) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new HttpError(`YouTube upload: HTTP ${response.status}: ${detail}`, response.status);
      }
    } catch (error) {
      if (signal?.aborted || error instanceof HttpError) throw error;
      // network error: resume
    }
  }
}

interface VideoResource {
  id?: string;
  status?: { privacyStatus?: string; uploadStatus?: string };
}

export async function uploadToYouTube(input: UploadInput, credentials: Credentials): Promise<UploadResult> {
  const { clip, file, signal } = input;
  const size = (await stat(file)).size;
  const snippet = youtubeSnippet(clip);

  const init = await call(
    "YouTube upload",
    `${hosts.youtube}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(size),
        "X-Upload-Content-Type": "video/mp4",
      },
      // Private first: the user decides when it goes public. The answer's status.privacyStatus tells what YouTube did.
      body: JSON.stringify({
        snippet: { ...snippet, categoryId: CATEGORY_ID },
        status: { privacyStatus: "private" },
      }),
    },
    signal,
  );
  const session = init.headers.get("Location");
  if (!session) throw new Error("YouTube upload: no upload session address in the answer");

  const done = await sendFile(session, file, size, credentials.accessToken, signal);
  const video = (await done.json().catch(() => ({}))) as VideoResource;
  if (!video.id) throw new Error("YouTube upload: the answer carried no video id");
  return {
    status: "posted",
    remoteId: video.id,
    url: `https://www.youtube.com/shorts/${video.id}`,
    privacy: video.status?.privacyStatus,
  };
}
