/**
 * TikTok inbox upload (`video.upload`): the video lands as a draft in the creator's TikTok inbox and the creator
 * finishes the post in the app. Direct posting needs `video.publish`, and unaudited apps can only post privately.
 * https://developers.tiktok.com/doc/content-posting-api-reference-upload-video
 * https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide (chunk rules)
 * https://developers.tiktok.com/doc/content-posting-api-reference-get-video-status
 *
 * The inbox endpoint takes no caption or hashtags, so the post text is not sent: the user writes it in the app.
 */
import { stat } from "node:fs/promises";

import { call, type Credentials, HttpError, hosts, sleep, tuning } from "../accounts";
import type { UploadInput, UploadResult } from "../post";

interface Envelope<T> {
  data?: T;
  error?: { code?: string; message?: string };
}

/**
 * Chunking of the transfer guide: a chunk is 5-64 MB, the last one absorbs the remainder (so
 * `total_chunk_count = floor(size / chunk_size)`), a file below one chunk goes whole, at most 1000 chunks.
 */
export function chunkPlan(size: number, chunkBytes: number): { chunkSize: number; count: number } {
  const count = Math.floor(size / chunkBytes);
  if (count <= 1) return { chunkSize: size, count: 1 };
  return { chunkSize: chunkBytes, count };
}

function checked<T>(what: string, body: Envelope<T>): T {
  if (body.error?.code && body.error.code !== "ok") {
    throw new Error(`${what}: ${body.error.code}${body.error.message ? `: ${body.error.message}` : ""}`);
  }
  if (!body.data) throw new Error(`${what}: the answer carried no data`);
  return body.data;
}

/** PUTs one chunk, retrying it after a network error or a 5xx. Returns the final HTTP status. */
async function sendChunk(
  uploadUrl: string,
  file: string,
  from: number,
  to: number,
  total: number,
  signal?: AbortSignal,
): Promise<number> {
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) {
      if (attempt > tuning.retries) throw new Error("TikTok upload: the connection kept failing, giving up");
      await sleep(tuning.retryDelayMs * 2 ** (attempt - 1), signal);
    }
    try {
      const response = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "video/mp4", "Content-Range": `bytes ${from}-${to - 1}/${total}` },
        body: Bun.file(file).slice(from, to),
        signal,
      });
      if (response.status === 201 || response.status === 206) return response.status;
      if (response.status < 500) {
        throw new HttpError(
          `TikTok upload: HTTP ${response.status}: ${(await response.text().catch(() => "")).slice(0, 200)}`,
          response.status,
        );
      }
    } catch (error) {
      if (signal?.aborted || error instanceof HttpError) throw error;
      // network error: retry the chunk
    }
  }
}

export async function uploadToTikTok(input: UploadInput, credentials: Credentials): Promise<UploadResult> {
  const { file, signal } = input;
  const auth = {
    Authorization: `Bearer ${credentials.accessToken}`,
    "Content-Type": "application/json; charset=UTF-8",
  };
  const size = (await stat(file)).size;
  const { chunkSize, count } = chunkPlan(size, tuning.tiktokChunkBytes);

  const init = checked(
    "TikTok upload",
    (await (
      await call(
        "TikTok upload",
        `${hosts.tiktokApi}/v2/post/publish/inbox/video/init/`,
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunkSize, total_chunk_count: count },
          }),
        },
        signal,
      )
    ).json()) as Envelope<{ publish_id?: string; upload_url?: string }>,
  );
  if (!init.publish_id || !init.upload_url) throw new Error("TikTok upload: the answer carried no upload address");

  for (let index = 0; index < count; index += 1) {
    const from = index * chunkSize;
    const last = index === count - 1;
    const status = await sendChunk(init.upload_url, file, from, last ? size : from + chunkSize, size, signal);
    if (last && status !== 201) throw new Error("TikTok upload: the last chunk was not accepted as complete");
  }

  // The file is with TikTok; wait for it to reach the creator's inbox.
  const deadline = Date.now() + tuning.pollTimeoutMs;
  for (;;) {
    const state = checked(
      "TikTok processing",
      (await (
        await call(
          "TikTok processing",
          `${hosts.tiktokApi}/v2/post/publish/status/fetch/`,
          { method: "POST", headers: auth, body: JSON.stringify({ publish_id: init.publish_id }) },
          signal,
        )
      ).json()) as Envelope<{ status?: string; fail_reason?: string }>,
    );
    if (state.status === "SEND_TO_USER_INBOX") return { status: "draft", remoteId: init.publish_id };
    if (state.status === "PUBLISH_COMPLETE") return { status: "posted", remoteId: init.publish_id };
    if (state.status === "FAILED")
      throw new Error(`TikTok rejected the video: ${state.fail_reason ?? "unknown reason"}`);
    if (Date.now() >= deadline) {
      throw new Error(
        `TikTok has not confirmed the draft yet (publish id ${init.publish_id}). Check the TikTok inbox before retrying`,
      );
    }
    await sleep(tuning.pollMs, signal);
  }
}
