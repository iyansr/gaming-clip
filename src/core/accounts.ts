/**
 * Posting accounts (Advanced mode, phase 6): per-platform OAuth client config and tokens, kept in
 * `<workspace>/accounts.json` (mode 0600, written like settings.json). Nothing here is ever returned to the UI or the
 * CLI except `accountStatus()`, which carries no secret and no token.
 *
 * Redirect URI the server must pass to startConnect / finishConnect (same value for both calls):
 *   http://127.0.0.1:<port>/api/accounts/<platform>/callback   (see `redirectUriFor`)
 * and the user must register exactly that URI with the platform:
 *   - YouTube: Google Cloud "Desktop app" OAuth client (accepts any loopback port) with the YouTube Data API enabled.
 *   - Instagram: Meta app with Facebook Login; add the URI to "Valid OAuth Redirect URIs".
 *   - TikTok: app with Login Kit + Content Posting API (`video.upload`); register the loopback URI with a wildcard
 *     port (http://127.0.0.1:[any]/api/accounts/tiktok/callback; the desktop flow accepts loopback hosts).
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { PostPlatform } from "../shared/types";
import { WORKSPACE_DIR } from "./config";
import { ConflictError, ValidationError } from "./store";

export const POST_PLATFORMS = ["youtube", "instagram", "tiktok"] as const satisfies readonly PostPlatform[];

export const PLATFORM_LABELS: Record<PostPlatform, string> = {
  youtube: "YouTube",
  instagram: "Instagram",
  tiktok: "TikTok",
};

export function isPostPlatform(value: unknown): value is PostPlatform {
  return typeof value === "string" && (POST_PLATFORMS as readonly string[]).includes(value);
}

/** The redirect URI to register with the platform and to pass to startConnect / finishConnect. */
export function redirectUriFor(platform: PostPlatform, port: number): string {
  return `http://127.0.0.1:${port}/api/accounts/${platform}/callback`;
}

/**
 * Vendor base URLs. Mutable so tests can point every platform at a local mock server; production never changes them.
 */
export const hosts = {
  googleAuth: "https://accounts.google.com",
  googleToken: "https://oauth2.googleapis.com",
  youtube: "https://www.googleapis.com",
  facebook: "https://www.facebook.com",
  graph: "https://graph.facebook.com",
  rupload: "https://rupload.facebook.com",
  tiktok: "https://www.tiktok.com",
  tiktokApi: "https://open.tiktokapis.com",
};

/** Retry and polling pace of the upload adapters. Mutable so tests do not wait for real seconds. */
export const tuning = {
  /** Pause before a failed upload request is retried (doubles each time). */
  retryDelayMs: 1000,
  /** Retries of one upload request after a network error or a 5xx answer. */
  retries: 5,
  /** Pause between status checks while a platform processes the video. */
  pollMs: 10_000,
  /** Give up waiting for the platform to finish processing after this long. */
  pollTimeoutMs: 10 * 60_000,
  /** TikTok chunk size for files over 64 MB (the API takes 5-64 MB chunks). */
  tiktokChunkBytes: 32 * 1024 * 1024,
};

/** Sleep that ends early with the signal's abort reason. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Graph API version the Instagram calls use (https://developers.facebook.com/docs/instagram-platform/content-publishing). */
export const GRAPH_VERSION = "v27.0";

/** `youtube.upload` can upload only: no read access to the channel. */
const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
/** Instagram API with Facebook Login: publish permission plus the page lookups that find the linked account. */
const INSTAGRAM_SCOPES = ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement"];
/** Inbox (draft) upload only; direct post needs `video.publish` and an audited app. */
const TIKTOK_SCOPE = "video.upload";

/** Tokens are refreshed this long before they expire (Meta's long-lived tokens last about 60 days). */
const REFRESH_MARGIN_MS: Record<PostPlatform, number> = {
  youtube: 60_000,
  instagram: 7 * 24 * 3_600_000,
  tiktok: 60_000,
};
const DEFAULT_META_LIFETIME_S = 60 * 24 * 3600;
const PENDING_TTL_MS = 10 * 60_000;

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

/** What the user pastes from the platform's developer console. `clientId` is the TikTok client key / Meta app id. */
export interface ClientConfig {
  clientId: string;
  clientSecret: string;
  /** Instagram only: Facebook Login for Business configuration id; replaces the scope list when set. */
  configId?: string;
}

interface Tokens {
  /** Bearer token the API calls use (Instagram: the Page access token). */
  accessToken: string;
  /** Google / TikTok refresh token; Instagram: the long-lived user token the Page token comes from. */
  refreshToken?: string;
  /** Epoch ms of `accessToken` expiry (Instagram: of the user token); absent = does not expire. */
  expiresAt?: number;
  refreshExpiresAt?: number;
  /** Shown in the UI, e.g. "@streamer". */
  name?: string;
  igUserId?: string;
  openId?: string;
}

interface StoredAccount {
  client?: ClientConfig;
  tokens?: Tokens;
}
type Store = Partial<Record<PostPlatform, StoredAccount>>;

export const accountsPath = () => join(WORKSPACE_DIR, "accounts.json");

function readStore(): Store {
  const file = accountsPath();
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

/** Serializes read-modify-write cycles of this process so a refresh never overwrites a config change. */
let writeChain: Promise<unknown> = Promise.resolve();

function mutateStore<T>(change: (store: Store) => T): Promise<T> {
  const run = async (): Promise<T> => {
    const store = readStore();
    const result = change(store);
    const file = accountsPath();
    await mkdir(WORKSPACE_DIR, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    try {
      // 0600: the file holds client secrets and tokens. The mode is applied again after the write because umask only
      // ever removes bits.
      await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
      if (process.platform !== "win32") await chmod(temp, 0o600);
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    return result;
  };
  const next = writeChain.then(run, run);
  writeChain = next.catch(() => {});
  return next;
}

// ---------------------------------------------------------------------------------------------
// Public status and client config
// ---------------------------------------------------------------------------------------------

export interface AccountStatus {
  connected: boolean;
  name?: string;
  /** Client id and secret are saved, so Connect can start. */
  configured: boolean;
}

/** Never contains a secret or a token. */
export function accountStatus(): Record<PostPlatform, AccountStatus> {
  const store = readStore();
  const status = {} as Record<PostPlatform, AccountStatus>;
  for (const platform of POST_PLATFORMS) {
    const account = store[platform];
    const entry: AccountStatus = {
      connected: Boolean(account?.tokens?.accessToken),
      configured: Boolean(account?.client?.clientId && account.client.clientSecret),
    };
    if (entry.connected && account?.tokens?.name) entry.name = account.tokens.name;
    status[platform] = entry;
  }
  return status;
}

function textField(value: unknown, name: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new ValidationError(`"${name}" must be a string`);
  return value.trim();
}

/**
 * Saves the OAuth client of a platform. Both fields empty removes the client and the account's tokens. A different
 * client id drops the tokens too (they belong to the old client).
 */
export async function saveClientConfig(platform: PostPlatform, config: unknown): Promise<void> {
  if (!isPostPlatform(platform)) throw new ValidationError(`Unknown platform "${String(platform)}"`);
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new ValidationError("The client config must be an object");
  }
  const input = config as Record<string, unknown>;
  const clientId = textField(input.clientId, "clientId");
  const clientSecret = textField(input.clientSecret, "clientSecret");
  const configId = platform === "instagram" ? textField(input.configId, "configId") : "";
  const label = PLATFORM_LABELS[platform];
  if ((clientId === "") !== (clientSecret === "")) {
    throw new ValidationError(`${label}: client id and client secret are both required`);
  }
  await mutateStore((store) => {
    const account = store[platform] ?? {};
    if (clientId === "") {
      delete store[platform];
      return;
    }
    if (account.client && account.client.clientId !== clientId) delete account.tokens;
    account.client = { clientId, clientSecret, ...(configId ? { configId } : {}) };
    store[platform] = account;
  });
}

/** Forgets the tokens (the client config stays). Revoking the grant is up to the user in the platform's settings. */
export async function disconnect(platform: PostPlatform): Promise<void> {
  if (!isPostPlatform(platform)) throw new ValidationError(`Unknown platform "${String(platform)}"`);
  await mutateStore((store) => {
    const account = store[platform];
    if (!account) return;
    delete account.tokens;
    if (!account.client) delete store[platform];
  });
}

// ---------------------------------------------------------------------------------------------
// HTTP helpers shared with the upload adapters
// ---------------------------------------------------------------------------------------------

/** Short message out of a vendor error body (Google, Graph and TikTok each shape it differently). */
export async function describeError(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const error = body.error;
    const nested = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
    const pick = [
      nested.message,
      body.error_description,
      typeof error === "string" ? error : "",
      nested.code,
      body.message,
    ].find((candidate) => typeof candidate === "string" && candidate !== "");
    if (typeof pick === "string") return pick.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.trim().slice(0, 300) || response.statusText;
}

/** A vendor answered with an error status. */
export class HttpError extends Error {
  override name = "HttpError";
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** fetch that turns a refused connection into a readable error and a bad status into `${what}: HTTP n: reason`. */
export async function call(what: string, url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`${what}: network error (${error instanceof Error ? error.message : String(error)})`, {
      cause: error,
    });
  }
  if (!response.ok) {
    throw new HttpError(`${what}: HTTP ${response.status}: ${await describeError(response)}`, response.status);
  }
  return response;
}

async function callJson<T>(what: string, url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
  const response = await call(what, url, init, signal);
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error(`${what}: the answer was not JSON`);
  }
}

const form = (values: Record<string, string>) =>
  ({
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
  }) satisfies RequestInit;

// ---------------------------------------------------------------------------------------------
// OAuth: connect
// ---------------------------------------------------------------------------------------------

interface Pending {
  platform: PostPlatform;
  verifier: string;
  redirectUri: string;
  expiresAt: number;
}
/** Authorization attempts in flight, by `state`. Lives in memory only: a restart cancels a half-done connect. */
const pending = new Map<string, Pending>();

function clientOf(platform: PostPlatform): ClientConfig {
  const client = readStore()[platform]?.client;
  if (!client?.clientId || !client.clientSecret) {
    throw new ValidationError(`${PLATFORM_LABELS[platform]} has no client id and secret yet: save them first`);
  }
  return client;
}

const base64url = (bytes: Buffer) => bytes.toString("base64url");

/** Builds the platform's consent URL and remembers `state` (and the PKCE verifier) for finishConnect. */
export function startConnect(platform: PostPlatform, redirectUri: string): { url: string } {
  if (!isPostPlatform(platform)) throw new ValidationError(`Unknown platform "${String(platform)}"`);
  const client = clientOf(platform);
  const now = Date.now();
  for (const [key, value] of pending) if (value.expiresAt <= now) pending.delete(key);

  const state = base64url(randomBytes(24));
  const verifier = base64url(randomBytes(48));
  pending.set(state, { platform, verifier, redirectUri, expiresAt: now + PENDING_TTL_MS });

  let base: string;
  let params: Record<string, string>;
  if (platform === "youtube") {
    base = `${hosts.googleAuth}/o/oauth2/v2/auth`;
    params = {
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: YOUTUBE_SCOPE,
      // offline + consent: Google only returns a refresh token on a consented, offline request.
      access_type: "offline",
      prompt: "consent",
      state,
      code_challenge: base64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
    };
  } else if (platform === "instagram") {
    // Facebook Login has no PKCE; `state` is the forgery check. https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow
    base = `${hosts.facebook}/${GRAPH_VERSION}/dialog/oauth`;
    params = {
      client_id: client.clientId,
      redirect_uri: redirectUri,
      state,
      response_type: "code",
      ...(client.configId ? { config_id: client.configId } : { scope: INSTAGRAM_SCOPES.join(",") }),
    };
  } else {
    // https://developers.tiktok.com/doc/login-kit-desktop (PKCE; the challenge is the hex SHA-256 of the verifier)
    base = `${hosts.tiktok}/v2/auth/authorize/`;
    params = {
      client_key: client.clientId,
      response_type: "code",
      scope: TIKTOK_SCOPE,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("hex"),
      code_challenge_method: "S256",
    };
  }
  return { url: `${base}?${new URLSearchParams(params).toString()}` };
}

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

interface TikTokTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_expires_in?: number;
  open_id?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

const expiry = (seconds: number | undefined, fallback?: number) => {
  const value = typeof seconds === "number" && seconds > 0 ? seconds : fallback;
  return value === undefined ? undefined : Date.now() + value * 1000;
};

async function exchangeGoogle(
  client: ClientConfig,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<Tokens> {
  const body = await callJson<GoogleTokenResponse>(
    "YouTube sign-in",
    `${hosts.googleToken}/token`,
    form({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }),
  );
  if (!body.access_token) throw new Error("YouTube sign-in: Google returned no access token");
  // Users can untick scopes on the consent screen.
  if (body.scope && !body.scope.split(" ").includes(YOUTUBE_SCOPE)) {
    throw new ValidationError("YouTube: the upload permission was not granted. Connect again and keep it ticked");
  }
  if (!body.refresh_token) {
    throw new ValidationError(
      "YouTube: Google returned no refresh token. Remove this app in your Google account's third-party access list and connect again",
    );
  }
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: expiry(body.expires_in, 3600) };
}

interface GraphPage {
  id: string;
  name?: string;
  access_token?: string;
  instagram_business_account?: { id: string; username?: string };
}

/** Long-lived (about 60 days) user token for a short-lived or an older long-lived one. */
async function longLivedMetaToken(
  client: ClientConfig,
  userToken: string,
): Promise<{ token: string; expiresAt: number }> {
  const query = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: client.clientId,
    client_secret: client.clientSecret,
    fb_exchange_token: userToken,
  });
  const body = await callJson<{ access_token?: string; expires_in?: number }>(
    "Instagram sign-in",
    `${hosts.graph}/${GRAPH_VERSION}/oauth/access_token?${query}`,
  );
  if (!body.access_token) throw new Error("Instagram sign-in: Meta returned no long-lived token");
  return { token: body.access_token, expiresAt: expiry(body.expires_in, DEFAULT_META_LIFETIME_S) as number };
}

/** The Page (and its Page token) linked to an Instagram professional account; `igUserId` picks one, else the first. */
async function metaPage(
  userToken: string,
  igUserId?: string,
): Promise<GraphPage & { instagram_business_account: { id: string; username?: string } }> {
  const query = new URLSearchParams({
    fields: "id,name,access_token,instagram_business_account{id,username}",
    limit: "100",
  });
  const body = await callJson<{ data?: GraphPage[] }>(
    "Instagram sign-in",
    `${hosts.graph}/${GRAPH_VERSION}/me/accounts?${query}`,
    { headers: { Authorization: `Bearer ${userToken}` } },
  );
  const linked = (body.data ?? []).filter(
    (page): page is GraphPage & { instagram_business_account: { id: string; username?: string } } =>
      Boolean(page.instagram_business_account?.id && page.access_token),
  );
  const page = igUserId ? linked.find((candidate) => candidate.instagram_business_account.id === igUserId) : linked[0];
  if (!page) {
    throw new ValidationError(
      "Instagram: no Instagram professional account linked to a Facebook Page was found for this login. Link one (Instagram settings → Account type and tools → Switch to professional, then connect it to a Page) and try again",
    );
  }
  return page;
}

async function exchangeMeta(client: ClientConfig, code: string, redirectUri: string): Promise<Tokens> {
  const query = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    client_secret: client.clientSecret,
    code,
  });
  const short = await callJson<{ access_token?: string }>(
    "Instagram sign-in",
    `${hosts.graph}/${GRAPH_VERSION}/oauth/access_token?${query}`,
  );
  if (!short.access_token) throw new Error("Instagram sign-in: Meta returned no access token");
  const long = await longLivedMetaToken(client, short.access_token);
  const page = await metaPage(long.token);
  const username = page.instagram_business_account.username;
  return {
    accessToken: page.access_token as string,
    refreshToken: long.token,
    expiresAt: long.expiresAt,
    igUserId: page.instagram_business_account.id,
    ...(username ? { name: `@${username}` } : page.name ? { name: page.name } : {}),
  };
}

async function exchangeTikTok(
  client: ClientConfig,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<Tokens> {
  const body = await callJson<TikTokTokenResponse>(
    "TikTok sign-in",
    `${hosts.tiktokApi}/v2/oauth/token/`,
    form({
      client_key: client.clientId,
      client_secret: client.clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  );
  if (!body.access_token || !body.refresh_token) {
    throw new Error(`TikTok sign-in: ${body.error_description || body.error || "TikTok returned no tokens"}`);
  }
  if (body.scope && !body.scope.split(",").includes(TIKTOK_SCOPE)) {
    throw new ValidationError("TikTok: the video upload permission was not granted. Connect again and allow it");
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: expiry(body.expires_in, 7200),
    refreshExpiresAt: expiry(body.refresh_expires_in),
    ...(body.open_id ? { openId: body.open_id } : {}),
  };
}

/**
 * Handles the redirect back from the platform: checks `state`, trades the code for tokens and saves them.
 * `query` is the callback URL's query string; `redirectUri` must be the value given to startConnect.
 */
export async function finishConnect(
  platform: PostPlatform,
  query: URLSearchParams,
  redirectUri: string,
): Promise<void> {
  if (!isPostPlatform(platform)) throw new ValidationError(`Unknown platform "${String(platform)}"`);
  const label = PLATFORM_LABELS[platform];
  const state = query.get("state") ?? "";
  const attempt = pending.get(state);
  // One use only: a replayed callback must fail.
  if (attempt) pending.delete(state);
  const failure = query.get("error");
  if (failure) {
    throw new ValidationError(
      `${label} sign-in was cancelled or refused: ${query.get("error_description") || failure}`,
    );
  }
  if (!attempt || attempt.platform !== platform || attempt.expiresAt <= Date.now()) {
    throw new ValidationError(`${label}: the sign-in link expired or is unknown. Press Connect again`);
  }
  if (attempt.redirectUri !== redirectUri) {
    throw new ValidationError(`${label}: the redirect address changed since Connect was pressed. Press Connect again`);
  }
  const code = query.get("code");
  if (!code) throw new ValidationError(`${label}: the callback carried no authorization code`);

  const client = clientOf(platform);
  const tokens =
    platform === "youtube"
      ? await exchangeGoogle(client, code, attempt.verifier, redirectUri)
      : platform === "instagram"
        ? await exchangeMeta(client, code, redirectUri)
        : await exchangeTikTok(client, code, attempt.verifier, redirectUri);
  await mutateStore((store) => {
    const account = store[platform];
    if (!account?.client || account.client.clientId !== client.clientId) {
      throw new ConflictError(`${label}: the client config changed during sign-in. Press Connect again`);
    }
    account.tokens = tokens;
  });
}

// ---------------------------------------------------------------------------------------------
// OAuth: use and refresh
// ---------------------------------------------------------------------------------------------

async function refreshTokens(platform: PostPlatform, client: ClientConfig, tokens: Tokens): Promise<Tokens> {
  if (platform === "youtube") {
    if (!tokens.refreshToken) throw new ConflictError("YouTube: no refresh token saved. Connect again");
    const body = await callJson<GoogleTokenResponse>(
      "YouTube token refresh",
      `${hosts.googleToken}/token`,
      form({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        refresh_token: tokens.refreshToken,
        grant_type: "refresh_token",
      }),
    );
    if (!body.access_token) throw new Error("YouTube token refresh: Google returned no access token");
    // Google keeps the refresh token unless it says otherwise.
    return {
      ...tokens,
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? tokens.refreshToken,
      expiresAt: expiry(body.expires_in, 3600),
    };
  }
  if (platform === "instagram") {
    if (!tokens.refreshToken || !tokens.igUserId) throw new ConflictError("Instagram: no login saved. Connect again");
    const long = await longLivedMetaToken(client, tokens.refreshToken);
    const page = await metaPage(long.token, tokens.igUserId);
    return { ...tokens, accessToken: page.access_token as string, refreshToken: long.token, expiresAt: long.expiresAt };
  }
  if (!tokens.refreshToken) throw new ConflictError("TikTok: no refresh token saved. Connect again");
  const body = await callJson<TikTokTokenResponse>(
    "TikTok token refresh",
    `${hosts.tiktokApi}/v2/oauth/token/`,
    form({
      client_key: client.clientId,
      client_secret: client.clientSecret,
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
    }),
  );
  if (!body.access_token || !body.refresh_token) {
    throw new Error(`TikTok token refresh: ${body.error_description || body.error || "TikTok returned no tokens"}`);
  }
  // TikTok rotates the refresh token: the old one stops working, so the new one must be saved.
  return {
    ...tokens,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: expiry(body.expires_in, 7200),
    refreshExpiresAt: expiry(body.refresh_expires_in),
  };
}

/** Refreshes in flight by platform: TikTok rotates refresh tokens, so two parallel refreshes would invalidate each other. */
const refreshing = new Map<PostPlatform, Promise<Tokens>>();

export interface Credentials {
  accessToken: string;
  /** Instagram professional account id. */
  igUserId?: string;
  openId?: string;
}

/**
 * Access token of a connected account, refreshed first when it is about to expire. Throws ConflictError when the
 * account is not connected or the grant is gone (the tokens are then forgotten so the UI shows "not connected").
 */
export async function accountCredentials(platform: PostPlatform): Promise<Credentials> {
  const label = PLATFORM_LABELS[platform];
  const account = readStore()[platform];
  const tokens = account?.tokens;
  if (!tokens?.accessToken) throw new ConflictError(`${label} is not connected: connect the account first`);
  const due = tokens.expiresAt !== undefined && tokens.expiresAt - Date.now() < REFRESH_MARGIN_MS[platform];
  if (!due) return credentialsOf(tokens);

  let run = refreshing.get(platform);
  if (!run) {
    const client = clientOf(platform);
    run = refreshTokens(platform, client, tokens).then(async (fresh) => {
      await mutateStore((store) => {
        const current = store[platform];
        // Skip when the account was disconnected or replaced while the refresh ran.
        if (current?.tokens && current.client?.clientId === client.clientId) current.tokens = fresh;
      });
      return fresh;
    });
    refreshing.set(platform, run);
    const clear = () => {
      if (refreshing.get(platform) === run) refreshing.delete(platform);
    };
    run.then(clear, clear);
  }
  try {
    return credentialsOf(await run);
  } catch (error) {
    // 400 / 401 from a token endpoint means the grant itself is gone (revoked, expired, rotated away).
    const grantGone = error instanceof HttpError && (error.status === 400 || error.status === 401);
    // Otherwise the old token may still work for a while. Meta refreshes a week ahead and refuses early refreshes
    // with a 400, so its unexpired token stays in use.
    const stillValid = tokens.expiresAt !== undefined && tokens.expiresAt > Date.now();
    if (stillValid && !(grantGone && platform !== "instagram")) return credentialsOf(tokens);
    if (grantGone) {
      await disconnect(platform);
      throw new ConflictError(`${label} access expired or was revoked. Connect the account again`);
    }
    throw error;
  }
}

const credentialsOf = (tokens: Tokens): Credentials => ({
  accessToken: tokens.accessToken,
  ...(tokens.igUserId ? { igUserId: tokens.igUserId } : {}),
  ...(tokens.openId ? { openId: tokens.openId } : {}),
});
