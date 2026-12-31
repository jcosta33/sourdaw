/**
 * Shared presentational primitives used across all preferences sections.
 */
import { type ReactElement, useState, useEffect, useRef } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawSettingGroup, DawSettingRow } from '#/components/daw/DawSettingRow';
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

// ── Rows ──────────────────────────────────────────────────────────────

export { DawSettingGroup as SettingGroup, DawSettingRow as SettingRow };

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
    <DawSettingRow label={label}>
        <Switch checked={value} onCheckedChange={onChange} aria-label={label} />
    </DawSettingRow>
);

// ── VoiceKeyEditor ────────────────────────────────────────────────────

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
        <DawSettingRow label="Voice Command Key" caption={listening ? 'Listening for keypress' : null}>
            <CaptureKeyButton
                ref={ref}
                recessed
                listening={listening}
                aria-label={listening ? undefined : `Voice command key ${currentKey.toUpperCase()} — Click to change`}
                className="h-[26px] min-w-16 px-3 text-xs"
                onClick={() => setListening(true)}
            >
                {listening ? 'Press a key...' : currentKey.toUpperCase()}
            </CaptureKeyButton>
        </DawSettingRow>
    );
};
