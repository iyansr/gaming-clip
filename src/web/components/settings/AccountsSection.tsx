import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import type { PostPlatform } from "../../../shared/types";
import { api, errorMessage, PLATFORM_LABELS, POST_PLATFORMS, type AccountsResponse } from "../../lib/api";
import { useAccounts } from "../../lib/hooks";
import { useToast } from "../../lib/toast";
import { Badge, Button } from "../ui";
import { Section, TextField } from "./parts";

/** What the user must know before posting to each platform. */
const PLATFORM_NOTES: Record<PostPlatform, ReactNode> = {
  youtube: (
    <>
      Create a Google Cloud OAuth client of type <em>Desktop app</em> and turn on the YouTube Data API. Google may force
      uploads from an unverified Google project to be <strong>private</strong>; the clip then shows the visibility
      YouTube reports.
    </>
  ),
  instagram: (
    <>
      Needs an Instagram <strong>professional</strong> (Business or Creator) account linked to a Facebook Page, and a
      Meta app with Facebook Login. The client id is the Meta app id. The configuration id is only for Facebook Login
      for Business.
    </>
  ),
  tiktok: (
    <>
      Needs a TikTok app with Login Kit and the Content Posting API. Uploads land as <strong>drafts</strong> in the
      TikTok app: you finish and publish them there. The client id is the TikTok client key.
    </>
  ),
};

type Status = AccountsResponse["accounts"][PostPlatform];

function CopyUri({ uri }: { uri: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(uri);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      toast.error(`Could not copy: ${errorMessage(e)}`);
    }
  };
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded bg-zinc-800 px-2 py-1.5 text-xs text-zinc-200" title={uri}>
        {uri}
      </code>
      <Button small onClick={() => void copy()} aria-label={`Copy the redirect URI: ${uri}`}>
        {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function PlatformCard({
  platform,
  status,
  redirectUri,
  onData,
  onRefresh,
}: {
  platform: PostPlatform;
  status: Status;
  redirectUri: string;
  onData: (data: AccountsResponse) => void;
  onRefresh: () => Promise<void>;
}) {
  const toast = useToast();
  const titleId = useId();
  const label = PLATFORM_LABELS[platform];
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [configId, setConfigId] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | "connect" | "disconnect" | null>(null);
  /** Set when the browser blocked the new tab: the user opens the sign-in page with this link. */
  const [signInUrl, setSignInUrl] = useState<string | null>(null);

  const typed = clientId.trim() !== "" || clientSecret.trim() !== "";
  const complete = clientId.trim() !== "" && clientSecret.trim() !== "";

  const save = async () => {
    setBusy("save");
    try {
      onData(
        await api.saveAccountConfig(platform, {
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
          ...(platform === "instagram" && configId.trim() ? { configId: configId.trim() } : {}),
        }),
      );
      setClientId("");
      setClientSecret("");
      setConfigId("");
      toast.info(`${label} client saved`);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!window.confirm(`Remove the ${label} client and sign out of ${label}?`)) return;
    setBusy("remove");
    try {
      onData(await api.saveAccountConfig(platform, { clientId: "", clientSecret: "" }));
      toast.info(`${label} client removed`);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  const connect = async () => {
    setBusy("connect");
    setSignInUrl(null);
    // The tab is opened before the request: browsers only allow a new tab straight from the click, not after a fetch.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    try {
      const { url } = await api.connectAccount(platform);
      if (tab) tab.location.href = url;
      else setSignInUrl(url);
    } catch (e) {
      tab?.close();
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    try {
      onData(await api.disconnectAccount(platform));
      toast.info(`Signed out of ${label}`);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-3 rounded-lg border border-zinc-700 bg-zinc-950 p-3"
      data-testid={`account-${platform}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h4 id={titleId} className="text-sm font-medium text-zinc-100">
          {label}
        </h4>
        {status.connected ? (
          <Badge tone="good">Connected{status.name ? ` as ${status.name}` : ""}</Badge>
        ) : status.configured ? (
          <Badge tone="info">Client saved, not connected</Badge>
        ) : (
          <Badge>Not set up</Badge>
        )}
      </div>

      <p className="text-xs text-zinc-400">{PLATFORM_NOTES[platform]}</p>

      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-zinc-300">Redirect URI to register with {label}</span>
        <CopyUri uri={redirectUri} />
      </div>

      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (complete) void save();
        }}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <TextField
            label="Client id"
            value={clientId}
            onChange={setClientId}
            placeholder={status.configured ? "saved, type to replace it" : "Paste the client id"}
          />
          <TextField
            label="Client secret"
            type="password"
            value={clientSecret}
            onChange={setClientSecret}
            placeholder={status.configured ? "saved, type to replace it" : "Paste the client secret"}
            help="Kept on this computer only and never shown again."
          />
        </div>
        {platform === "instagram" && (
          <TextField
            label="Configuration id (optional)"
            value={configId}
            onChange={setConfigId}
            help="Facebook Login for Business only. Replaces the permission list."
          />
        )}
        {typed && !complete && <p className="text-xs text-amber-300">Both the client id and the secret are needed.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" small disabled={!complete || busy !== null}>
            {busy === "save" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Save client
          </Button>
          {status.configured && (
            <Button
              small
              variant="ghost"
              className="text-red-300"
              disabled={busy !== null}
              onClick={() => void remove()}
            >
              {busy === "remove" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Remove client
            </Button>
          )}
        </div>
      </form>

      <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-3">
        <Button
          small
          variant="primary"
          disabled={!status.configured || busy !== null}
          onClick={() => void connect()}
          title={
            status.configured ? `Opens the ${label} sign-in page in a new tab` : "Save the client id and secret first"
          }
        >
          {busy === "connect" ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <ExternalLink className="size-3.5" aria-hidden />
          )}
          {status.connected ? "Reconnect" : "Connect"}
        </Button>
        {status.connected && (
          <Button small disabled={busy !== null} onClick={() => void disconnect()}>
            {busy === "disconnect" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Disconnect
          </Button>
        )}
        {!status.configured && <span className="text-xs text-zinc-400">Save the client id and secret to connect.</span>}
        {status.configured && !status.connected && (
          <span className="text-xs text-zinc-400">
            Finish the sign-in in the new tab, then come back here: the status updates by itself.
          </span>
        )}
        {status.configured && (
          <Button small variant="ghost" onClick={() => void onRefresh()}>
            Refresh
          </Button>
        )}
      </div>
      {signInUrl && (
        <p role="status" className="text-xs text-amber-300">
          The browser blocked the new tab.{" "}
          <a
            href={signInUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="underline hover:text-amber-200 focus-visible:outline-2 focus-visible:outline-indigo-400"
          >
            Open the {label} sign-in page
          </a>
          .
        </p>
      )}
    </section>
  );
}

/** Posting accounts of the Advanced mode. Mounted only while Advanced mode is on. */
export function AccountsSection() {
  const { data, error, refresh, apply } = useAccounts(true);
  return (
    <Section
      title="Accounts"
      intro="Where finished clips can be posted. Posting is always your own click, and only for clips that passed the review. Tokens stay on this computer."
    >
      {error && (
        <p role="alert" className="rounded-md border border-red-800 bg-red-950/60 px-3 py-2 text-sm text-red-200">
          The accounts could not be loaded: {error}
        </p>
      )}
      {!data && !error && (
        <p className="flex items-center gap-2 text-sm text-zinc-400">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading the accounts...
        </p>
      )}
      {data && (
        <div className="flex flex-col gap-3">
          {POST_PLATFORMS.map((platform) => (
            <PlatformCard
              key={platform}
              platform={platform}
              status={data.accounts[platform]}
              redirectUri={data.redirectUris[platform]}
              onData={apply}
              onRefresh={refresh}
            />
          ))}
        </div>
      )}
    </Section>
  );
}
