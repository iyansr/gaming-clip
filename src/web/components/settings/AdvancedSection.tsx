import { Loader2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import type { RuleResult } from "../../../core/rules";
import type { SettingField } from "../../../core/settings";
import {
  DEFAULT_LOUDNESS_TARGET,
  LOUDNESS_TARGET_RANGE,
  MAX_PROMPT_CHARS,
  type SpeakerEngine,
} from "../../../shared/settings";
import { api, errorMessage } from "../../lib/api";
import { cn } from "../../lib/format";
import { Badge, Button, inputClass } from "../ui";
import { envNote, Section, TextField, type SectionProps } from "./parts";

interface CheckProps {
  title: string;
  text: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  note?: ReactNode;
  switchRole?: boolean;
}

/** One option row: same card look as the Highlight AI choices, with a checkbox (or the master switch) instead of a radio. */
function Check({ title, text, checked, onChange, disabled, note, switchRole }: CheckProps) {
  const describedBy = useId();
  return (
    <div className="flex flex-col gap-1">
      <label
        className={cn(
          "flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-700 bg-zinc-950 p-3 has-[:checked]:border-indigo-400 has-[:checked]:bg-indigo-950/40 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-indigo-400",
          disabled && "cursor-not-allowed opacity-60",
        )}
      >
        <input
          type="checkbox"
          role={switchRole ? "switch" : undefined}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          aria-describedby={describedBy}
          className="mt-0.5 size-4 shrink-0 outline-none"
        />
        <span className="flex flex-col gap-0.5">
          <span className="text-sm font-medium text-zinc-100">{title}</span>
          <span className="text-xs text-zinc-400">{text}</span>
        </span>
      </label>
      <div id={describedBy} className="text-xs text-zinc-400 empty:hidden">
        {note}
      </div>
    </div>
  );
}

function LoudnessField({
  value,
  onChange,
  disabled,
  note,
}: {
  value: number;
  onChange: (value: number) => void;
  disabled: boolean;
  note: ReactNode;
}) {
  const inputId = useId();
  const describedBy = useId();
  const { min, max } = LOUDNESS_TARGET_RANGE;
  // What the user is typing; the draft only takes values the server would accept, so Save never sends a bad number.
  const [text, setText] = useState(String(value));
  const parsed = text.trim() === "" ? NaN : Number(text);
  const valid = Number.isFinite(parsed) && parsed >= min && parsed <= max;
  return (
    <div className="flex max-w-xs flex-col gap-1">
      <label htmlFor={inputId} className="text-xs font-medium text-zinc-300">
        Loudness target (LUFS)
      </label>
      <input
        id={inputId}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        value={text}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value);
          const next = e.target.value.trim() === "" ? NaN : Number(e.target.value);
          if (Number.isFinite(next) && next >= min && next <= max) onChange(next);
        }}
        onBlur={() => setText(String(value))}
        aria-invalid={!valid}
        aria-describedby={describedBy}
        className={inputClass}
      />
      <p id={describedBy} className="flex flex-col gap-0.5 text-xs text-zinc-400">
        {!valid && (
          <span role="alert" className="text-amber-300">
            Enter a number from {min} to {max}. The last valid value ({value}) is kept.
          </span>
        )}
        {note}
        <span>
          Quiet is more negative. {DEFAULT_LOUDNESS_TARGET} is the default; only Spotify documents it as its own level,
          so treat it as a starting point and not as a rule of every platform.
        </span>
      </p>
    </div>
  );
}

const SPEAKER_CHOICES: { id: SpeakerEngine; title: string; text: string }[] = [
  { id: "off", title: "Off", text: "Every word is treated as the streamer's." },
  {
    id: "local",
    title: "On this computer",
    text: "Finds the voices with a local model. Nothing is uploaded; the model files are downloaded once.",
  },
  {
    id: "elevenlabs",
    title: "ElevenLabs",
    text: "Sends the audio to ElevenLabs, which also replaces the Whisper transcript of the project. Needs an ElevenLabs key.",
  },
];

function SpeakersField({ settings, draft, update }: SectionProps) {
  const name = useId();
  const describedBy = useId();
  const engineLocked = settings.sources.advSpeakers === "env";
  const keyLocked = settings.sources.elevenLabsApiKey === "env";
  const keySaved = (settings.elevenLabsApiKeySet && !draft.clearElevenLabsApiKey) || draft.elevenLabsApiKey !== "";
  return (
    <fieldset className="flex flex-col gap-2" disabled={engineLocked} aria-describedby={describedBy}>
      <legend className="mb-1 text-sm font-medium text-zinc-100">Speakers</legend>
      <p id={describedBy} className="text-xs text-zinc-400">
        Labels who said each word, so captions can show other voices in a second colour. The streamer is the speaker
        that matches the facecam mouth, or the one with the most talk time when that is not available.
      </p>
      {engineLocked && <p className="text-xs">{envNote(settings, "advSpeakers")}</p>}
      {SPEAKER_CHOICES.map((choice) => (
        <label
          key={choice.id}
          className={cn(
            "flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-700 bg-zinc-950 p-3 has-[:checked]:border-indigo-400 has-[:checked]:bg-indigo-950/40 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-indigo-400",
            engineLocked && "cursor-not-allowed opacity-60",
          )}
        >
          <input
            type="radio"
            name={name}
            value={choice.id}
            checked={draft.advSpeakers === choice.id}
            onChange={() => update({ advSpeakers: choice.id })}
            className="mt-0.5 size-4 shrink-0 outline-none"
          />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium text-zinc-100">{choice.title}</span>
            <span className="text-xs text-zinc-400">{choice.text}</span>
          </span>
        </label>
      ))}
      {draft.advSpeakers === "elevenlabs" && (
        <div className="flex flex-col gap-1">
          <TextField
            label="ElevenLabs API key"
            type="password"
            value={draft.elevenLabsApiKey}
            onChange={(elevenLabsApiKey) => update({ elevenLabsApiKey, clearElevenLabsApiKey: false })}
            disabled={keyLocked}
            note={envNote(settings, "elevenLabsApiKey")}
            placeholder={keySaved ? "saved, type to replace it" : "Paste your key here"}
            help="Kept on this computer only and never shown again."
          />
          {keySaved && !keyLocked && (
            <div className="flex items-center gap-2 text-xs">
              <Badge tone={draft.elevenLabsApiKey !== "" ? "info" : "good"}>
                {draft.elevenLabsApiKey !== "" ? "new key, not saved yet" : "saved"}
              </Badge>
              {settings.elevenLabsApiKeySet && draft.elevenLabsApiKey === "" && (
                <button
                  type="button"
                  onClick={() => update({ clearElevenLabsApiKey: !draft.clearElevenLabsApiKey })}
                  className="rounded text-indigo-300 underline hover:text-indigo-200"
                >
                  Remove saved key
                </button>
              )}
            </div>
          )}
          {draft.clearElevenLabsApiKey && (
            <p className="text-xs text-amber-300">The saved key will be removed when you save.</p>
          )}
          {!keySaved && <p className="text-xs text-amber-300">Without a key, a project cannot use this option.</p>}
        </div>
      )}
    </fieldset>
  );
}

function RulesField({ draft, update, disabled, note }: SectionProps & { disabled: boolean; note: ReactNode }) {
  const id = useId();
  const describedBy = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-zinc-300">
        Rules
      </label>
      <textarea
        id={id}
        rows={5}
        maxLength={MAX_PROMPT_CHARS}
        value={draft.advRules}
        disabled={disabled}
        onChange={(e) => update({ advRules: e.target.value })}
        spellCheck={false}
        aria-describedby={describedBy}
        placeholder="For example: never cut a sentence in half. Keep the loudest hit of a clip for the ending."
        className={cn(inputClass, "h-auto resize-y py-2 font-mono text-xs leading-relaxed")}
      />
      <p id={describedBy} className="flex justify-between gap-3 text-xs text-zinc-400">
        <span>
          Notes the planner and critics always read. Used only while Story plan or Review is on.
          {note}
        </span>
        <span className="shrink-0 tabular-nums">
          {draft.advRules.length}/{MAX_PROMPT_CHARS}
        </span>
      </p>
    </div>
  );
}

const MAX_COMPLAINT_CHARS = 500;

/** What the rule did, in words for the user. */
function ruleSummary(result: RuleResult): string {
  if (result.kind === "note") return `Added to Rules: "${result.line}"`;
  const name = String(result.check);
  const verb = result.change === "enabled" ? "turned on" : "tightened";
  return `Quality check "${name}" ${verb}. ${result.detail}`;
}

/** One sentence of what went wrong becomes a rule: a quality check is turned on or tightened, else a line joins Rules. */
function AddRuleField({ onAdded }: { onAdded: (result: RuleResult) => void }) {
  const id = useId();
  const describedBy = useId();
  const [complaint, setComplaint] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const ready = complaint.trim() !== "" && !busy;

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setOutcome(null);
    try {
      const result = await api.addRule(complaint.trim());
      setOutcome({ tone: "info", text: ruleSummary(result) });
      setComplaint("");
      onAdded(result);
    } catch (e) {
      setOutcome({ tone: "error", text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={id} className="text-xs font-medium text-zinc-300">
        Add a rule
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          type="text"
          value={complaint}
          maxLength={MAX_COMPLAINT_CHARS}
          disabled={busy}
          onChange={(e) => setComplaint(e.target.value)}
          autoComplete="off"
          aria-describedby={describedBy}
          placeholder="For example: the sound effects are too loud over my voice"
          className={inputClass}
        />
        <Button type="submit" variant="primary" disabled={!ready}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          Add
        </Button>
      </div>
      <p id={describedBy} className="text-xs text-zinc-400">
        Say what went wrong. A quality check that covers it is turned on or made stricter; otherwise a line is added to
        the Rules below. This saves at once, without the Save button.
      </p>
      <div role={outcome?.tone === "error" ? "alert" : "status"} className="text-xs empty:hidden">
        {outcome && (
          <span className={outcome.tone === "error" ? "text-red-300" : "text-emerald-300"}>{outcome.text}</span>
        )}
      </div>
    </form>
  );
}

export function AdvancedSection(props: SectionProps & { onRuleAdded: (result: RuleResult) => void }) {
  const { settings, draft, update, onRuleAdded } = props;
  const locked = (field: SettingField) => settings.sources[field] === "env";
  const eventsNeedAi = draft.aiMode === "off";
  return (
    <Section
      title="Advanced"
      intro="Extra analysis and checks for people who want more. Off, the app behaves exactly as before."
    >
      <Check
        switchRole
        title="Advanced mode"
        text="Turns on the options below. They only change something once you tick them."
        checked={draft.advancedMode}
        onChange={(advancedMode) => update({ advancedMode })}
        disabled={locked("advancedMode")}
        note={envNote(settings, "advancedMode")}
      />
      {draft.advancedMode && (
        <div className="flex flex-col gap-3">
          <Check
            title="Events"
            text="Finds loud impacts, quiet stretches and frozen stretches in the video, and shows them to the highlight AI and to AI edit."
            checked={draft.advEvents}
            onChange={(advEvents) => update({ advEvents })}
            disabled={eventsNeedAi || locked("advEvents")}
            note={
              eventsNeedAi ? (
                <span className="text-amber-300">
                  Needs Highlight AI. It only feeds the AI, so it stays unused while the AI is off.
                </span>
              ) : (
                envNote(settings, "advEvents")
              )
            }
          />
          <Check
            title="Quality checks"
            text="Measures each finished video for one-frame flashes, frozen frames, loudness, true peak and sounds louder than the voice. It reports faults and does not fix them."
            checked={draft.advQualityChecks}
            onChange={(advQualityChecks) => update({ advQualityChecks })}
            disabled={locked("advQualityChecks")}
            note={envNote(settings, "advQualityChecks")}
          />
          {draft.advQualityChecks && (
            <LoudnessField
              value={draft.advLoudnessTarget}
              onChange={(advLoudnessTarget) => update({ advLoudnessTarget })}
              disabled={locked("advLoudnessTarget")}
              note={envNote(settings, "advLoudnessTarget")}
            />
          )}
          <SpeakersField {...props} />
          <Check
            title="Story plan"
            text="The AI plans each clip as story beats: it can reorder moments and choose music, looks, slow motion and zooms for each beat. You can still edit the result on the timeline."
            checked={draft.advStoryPlan}
            onChange={(advStoryPlan) => update({ advStoryPlan })}
            disabled={eventsNeedAi || locked("advStoryPlan")}
            note={
              eventsNeedAi ? (
                <span className="text-amber-300">Needs Highlight AI. It stays unused while the AI is off.</span>
              ) : (
                <>
                  {envNote(settings, "advStoryPlan")}
                  <span>
                    The planner also looks at frames of the video, so it works best with an AI that accepts images. If
                    yours does not, it plans from the transcript and the events only.
                  </span>
                </>
              )
            }
          />
          <Check
            title="Review"
            text="After a clip renders, critics judge its story, captions and technical quality, and send faults back to the planner. A clip that never passes is marked Needs review. It is never discarded."
            checked={draft.advReview}
            onChange={(advReview) => update({ advReview })}
            disabled={eventsNeedAi || locked("advReview")}
            note={
              eventsNeedAi ? (
                <span className="text-amber-300">Needs Highlight AI. It stays unused while the AI is off.</span>
              ) : (
                <>
                  {envNote(settings, "advReview")}
                  <span>
                    Cost: up to 4 model calls per round, 3 rounds, per clip. Limit: the critics see frames of the video.
                    They cannot hear the mix or see motion between frames.
                  </span>
                </>
              )
            }
          />
          <AddRuleField onAdded={onRuleAdded} />
          {(draft.advStoryPlan || draft.advReview) && (
            <RulesField {...props} disabled={locked("advRules")} note={envNote(settings, "advRules")} />
          )}
        </div>
      )}
    </Section>
  );
}
