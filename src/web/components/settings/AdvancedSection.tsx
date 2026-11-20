import { useId, useState, type ReactNode } from "react";

import type { SettingField } from "../../../core/settings";
import { DEFAULT_LOUDNESS_TARGET, LOUDNESS_TARGET_RANGE } from "../../../shared/settings";
import { cn } from "../../lib/format";
import { inputClass } from "../ui";
import { envNote, Section, type SectionProps } from "./parts";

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

export function AdvancedSection({ settings, draft, update }: SectionProps) {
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
        </div>
      )}
    </Section>
  );
}
