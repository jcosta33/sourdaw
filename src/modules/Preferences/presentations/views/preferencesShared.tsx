/**
 * Shared presentational primitives used across all preferences sections.
 */
import { type ReactElement, useState, useEffect, useId, useRef } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Switch } from '#/components/ui/switch';

import { GRID_SNAP_OPTIONS, type GridSnapOption } from '../../models/Preferences';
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

// ── SettingRow ────────────────────────────────────────────────────────

/** One setting: its name, its control and, where there is more to say, a caption. A narrow dialog stacks them. */
export const SettingRow = ({
    label,
    labelId,
    caption,
    children,
}: {
    label: string;
    labelId?: string;
    caption?: React.ReactNode;
    children: React.ReactNode;
}): ReactElement => (
    <div className="grid grid-cols-[140px_276px_minmax(0,1fr)] items-start gap-x-5 gap-y-1 @max-[780px]:grid-cols-[140px_minmax(0,1fr)] @max-[640px]:grid-cols-1">
        <span id={labelId} className="text-xs leading-[26px] text-text-secondary">
            {label}
        </span>
        <div className="flex min-h-[26px] min-w-0 items-center gap-2.5">{children}</div>
        {caption ? (
            <div className="pt-[5.5px] text-caption leading-[15px] text-pretty text-text-tertiary @max-[780px]:col-start-2 @max-[780px]:pt-0 @max-[640px]:col-start-1">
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
        <SettingRow label="Voice Command Key" caption={listening ? 'Listening for keypress' : VOICE_KEY_IDLE_HINT}>
            <CaptureKeyButton
                ref={ref}
                listening={listening}
                // The visible hint sits outside the button, so the button's own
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

// ── GridSubdivisionSection ────────────────────────────────────────────

export const GridSubdivisionSection = ({
    value,
    onChange,
}: {
    value: GridSnapOption;
    onChange: (v: GridSnapOption) => void;
}): ReactElement => {
    const labelId = useId();

    return (
        <SettingRow label="Grid Snap" labelId={labelId} caption="Note values in 4/4. T is a triplet, D is dotted.">
            <DawKeySlot size="panel" columns={{ most: 7, minWidth: 34 }} role="group" aria-labelledby={labelId}>
                {GRID_SNAP_OPTIONS.map((option) => (
                    <Button
                        key={option.value}
                        variant="segment"
                        size="panel-segment"
                        className="px-0"
                        aria-pressed={value === option.value}
                        onClick={() => onChange(option.value)}
                    >
                        {option.label}
                    </Button>
                ))}
            </DawKeySlot>
        </SettingRow>
    );
};
