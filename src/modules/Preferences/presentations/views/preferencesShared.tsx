/**
 * Shared presentational primitives used across all preferences sections.
 */
import { type ReactElement, useState, useEffect, useRef } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { Stack } from '#/components/layout';
import { Switch } from '#/components/ui/switch';

import { CaptureKeyButton } from '../components/CaptureKeyButton';

// ── FieldGroup ────────────────────────────────────────────────────────

export const FieldGroup = ({ label, children }: { label: string; children: React.ReactNode }): ReactElement => (
    <Stack as="section" gap={1.5}>
        <label className="block">
            <DawEyebrowLabel size="sm" className="text-foreground">
                {label}
            </DawEyebrowLabel>
        </label>
        {children}
    </Stack>
);

// ── SettingGroup ──────────────────────────────────────────────────────

/** Rows that belong together. A hairline stands in the middle of the space between one group and the next. */
export const SettingGroup = ({ children }: { children: React.ReactNode }): ReactElement => (
    <div className="flex flex-col gap-4 not-first:mt-[26px] not-first:border-t not-first:border-border not-first:pt-[25px]">
        {children}
    </div>
);

// ── SettingRow ────────────────────────────────────────────────────────

/**
 * One setting: its name, its control and, under the control, a status where there is one. `info` is a fact
 * behind an icon after the name; with `infoId` it is also there for a control to be described by.
 */
export const SettingRow = ({
    label,
    info,
    infoId,
    caption,
    children,
}: {
    label: string;
    info?: string;
    infoId?: string;
    caption?: React.ReactNode;
    children: React.ReactNode;
}): ReactElement => (
    <div className="grid grid-cols-[180px_minmax(0,1fr)] items-start gap-x-5 gap-y-1 @max-[640px]:grid-cols-1">
        <div className="flex min-h-[26px] min-w-0 items-center gap-1.5">
            <span className="text-xs leading-[26px] text-text-secondary">{label}</span>
            {info ? <DawInfoTip about={label}>{info}</DawInfoTip> : null}
            {info && infoId ? (
                <span id={infoId} hidden>
                    {info}
                </span>
            ) : null}
        </div>
        <div className="flex min-h-[26px] min-w-0 items-center gap-2.5">{children}</div>
        {caption ? (
            <div className="col-start-2 text-caption leading-[15px] text-pretty text-text-tertiary @max-[640px]:col-start-1">
                {caption}
            </div>
        ) : null}
    </div>
);

// ── ToggleRow ─────────────────────────────────────────────────────────

export const ToggleRow = ({
    label,
    value,
    onChange,
}: {
    label: string;
    value: boolean;
    onChange: (v: boolean) => void;
}): ReactElement => (
    <SettingRow label={label}>
        <Switch checked={value} onCheckedChange={onChange} aria-label={label} />
    </SettingRow>
);

// ── VoiceKeyEditor ────────────────────────────────────────────────────

const VOICE_KEY_IDLE_HINT = 'Click to change — hold to activate voice input';

export const VoiceKeyEditor = ({
    currentKey,
    onChange,
}: {
    currentKey: string;
    onChange: (key: string) => void;
}): ReactElement => {
    const [listening, setListening] = useState(false);
    const ref = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (!listening) {
            return undefined;
        }
        const handler = (event: KeyboardEvent) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.key.length === 1) {
                onChange(event.key.toLowerCase());
            }
            setListening(false);
        };
        window.addEventListener('keydown', handler, true);
        return () => window.removeEventListener('keydown', handler, true);
    }, [listening, onChange]);

    return (
        <SettingRow
            label="Voice Command Key"
            info={VOICE_KEY_IDLE_HINT}
            caption={listening ? 'Listening for keypress' : null}
        >
            <CaptureKeyButton
                ref={ref}
                recessed
                listening={listening}
                // The hint sits outside the button, so the button's own
                // accessible name must carry it: assistive tech (and the
                // display-scale E2E) address this control by that hint.
                aria-label={
                    listening ? undefined : `Voice command key ${currentKey.toUpperCase()} — ${VOICE_KEY_IDLE_HINT}`
                }
                className="h-[26px] min-w-16 px-3 text-xs"
                onClick={() => setListening(true)}
            >
                {listening ? 'Press a key...' : currentKey.toUpperCase()}
            </CaptureKeyButton>
        </SettingRow>
    );
};
