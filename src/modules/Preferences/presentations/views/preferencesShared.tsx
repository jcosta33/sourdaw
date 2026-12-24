/**
 * Shared presentational primitives used across all preferences sections.
 */
import { type ReactElement, useState, useEffect, useRef } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Switch } from '#/components/ui/switch';

import { GRID_SNAP_OPTIONS, type GridSnapOption } from '../../models/Preferences';
import { CaptureKeyButton } from '../components/CaptureKeyButton';

// ── SectionTitle ──────────────────────────────────────────────────────

export const SectionTitle = ({ icon, title }: { icon: ReactElement; title: string }): ReactElement => (
    <Row gap={2}>
        <span className="shrink-0 text-muted-foreground">{icon}</span>
        <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
    </Row>
);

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

// ── ToggleRow ─────────────────────────────────────────────────────────

export const ToggleRow = ({
    label,
    value,
    onChange,
    descriptionId,
}: {
    label: string;
    value: boolean;
    onChange: (v: boolean) => void;
    descriptionId?: string;
}): ReactElement => (
    <Row justify="between">
        <span className="text-xs text-foreground">{label}</span>
        <Switch checked={value} onCheckedChange={onChange} aria-label={label} aria-describedby={descriptionId} />
    </Row>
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
        <FieldGroup label="Voice Command Key">
            <Row gap={2}>
                <CaptureKeyButton
                    ref={ref}
                    listening={listening}
                    // The visible hint is a sibling span, so the button's own
                    // accessible name must carry it: assistive tech (and the
                    // display-scale E2E) address this control by that hint.
                    aria-label={
                        listening ? undefined : `Voice command key ${currentKey.toUpperCase()} — ${VOICE_KEY_IDLE_HINT}`
                    }
                    className="px-3 py-1.5 text-xs"
                    onClick={() => setListening(true)}
                >
                    {listening ? 'Press a key...' : currentKey.toUpperCase()}
                </CaptureKeyButton>
                <span className="text-caption text-muted-foreground">
                    {listening ? 'Listening for keypress' : VOICE_KEY_IDLE_HINT}
                </span>
            </Row>
        </FieldGroup>
    );
};

// ── GridSubdivisionSection ────────────────────────────────────────────

const GRID_GROUPS: { label: string; options: GridSnapOption[] }[] = [
    { label: 'Standard', options: ['bar', 'beat', '1/2', '1/4', '1/8', '1/16', '1/32'] },
    { label: 'Triplet', options: ['1/4T', '1/8T', '1/16T'] },
    { label: 'Dotted', options: ['1/4D', '1/8D'] },
    { label: '', options: ['off'] },
];

const gridSnapLabel = (option: GridSnapOption): string =>
    GRID_SNAP_OPTIONS.find((entry) => entry.value === option)?.label ?? option;

export const GridSubdivisionSection = ({
    value,
    onChange,
}: {
    value: GridSnapOption;
    onChange: (v: GridSnapOption) => void;
}): ReactElement => (
    <FieldGroup label="Grid Snap">
        <Stack gap={1.5}>
            {GRID_GROUPS.map((group) => (
                <Row gap={1} key={group.label}>
                    <span className="text-[11px] text-muted-foreground w-12 shrink-0">{group.label}</span>
                    <DawKeySlot outlined={false}>
                        {group.options.map((opt) => (
                            <Button
                                key={opt}
                                variant="segment"
                                size="sm"
                                aria-pressed={value === opt}
                                onClick={() => onChange(opt)}
                            >
                                {gridSnapLabel(opt)}
                            </Button>
                        ))}
                    </DawKeySlot>
                </Row>
            ))}
        </Stack>
    </FieldGroup>
);
