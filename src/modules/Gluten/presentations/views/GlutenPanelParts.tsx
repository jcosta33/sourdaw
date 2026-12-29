import { type ReactElement, type ReactNode, useLayoutEffect, useRef, useState } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';

import { type GlutenPatch } from '../../models/GlutenPatch';
import { type GlutenControlGate } from '../../models/GlutenTopologyGating';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';

import { formatValue } from './glutenPanelModel';

export const LensBar = ({
    label,
    value,
    accentColor,
}: {
    label: string;
    value: number;
    accentColor: string;
}): ReactElement => (
    <Stack gap={1}>
        <Row justify="between" gap={2} className="text-caption text-muted-foreground">
            <span>{label}</span>
            <span className="font-mono text-micro text-foreground/80">{Math.round(value * 100)}%</span>
        </Row>
        <div className="h-1.5 rounded-full bg-white/6">
            <div
                className="h-full rounded-full"
                style={{ width: `${Math.round(value * 100)}%`, backgroundColor: accentColor }}
            />
        </div>
    </Stack>
);

export const ControlCard = ({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string | null;
    children: ReactNode;
}): ReactElement => (
    <DawPluginSectionCard
        aria-label={title}
        className="gluten-window min-w-0"
        title={title}
        titleClassName="text-[var(--color-accent-lavender)]/68"
    >
        {detail ? <p className="wrap-anywhere text-compact leading-snug text-muted-foreground">{detail}</p> : null}
        {children}
    </DawPluginSectionCard>
);

/**
 * A chip that refuses its write while no live stage can hear the parameter
 * behind it.
 *
 * `aria-disabled` rather than the `disabled` attribute, following the Dutch
 * Oven's `GatedChip`: a chip disabled here is always carrying a `title` that
 * explains itself, and the HTML attribute would take it out of the tab order
 * and out of a screen reader's reach — leaving a keyboard user with a control
 * that is dead *and* silent about why. The click handler is guarded rather than
 * removed so the refusal is this component's behaviour and cannot be lost by a
 * caller spelling a prop differently.
 *
 * `gate` is required rather than optional so a new chip cannot be added without
 * its author deciding what it does on each topology.
 */
export const ToggleChip = ({
    label,
    active,
    accentColor,
    onClick,
    gate,
}: {
    label: string;
    active: boolean;
    accentColor: string;
    onClick: () => void;
    gate: GlutenControlGate;
}): ReactElement => (
    <DawPluginChip
        active={active}
        tone="neutral"
        size="sm"
        style={active ? { borderColor: accentColor, color: accentColor } : undefined}
        aria-disabled={gate.isInert || undefined}
        title={gate.explanation ?? undefined}
        onClick={() => {
            if (gate.isInert) {
                return;
            }
            onClick();
        }}
    >
        {label}
    </DawPluginChip>
);

export const Knob = ({
    deviceId,
    value,
    param,
    label,
    min,
    max,
    step,
    defaultValue,
    unit,
    gate,
    activeRange,
}: {
    deviceId: string;
    value: number;
    param: keyof GlutenPatch;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    unit?: string;
    gate: GlutenControlGate;
    /** Selected-engine travel; `min`/`max` remain the persisted parameter domain. */
    activeRange?: { min: number; max: number };
}): ReactElement => {
    const [preview, setPreview] = useState<{ deviceId: string; param: keyof GlutenPatch; value: number } | null>(null);
    const mountedRef = useRef(true);
    useLayoutEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const displayValue = preview?.deviceId === deviceId && preview.param === param ? preview.value : value;
    return (
        <Stack align="center" gap={1}>
            <RotaryKnob
                value={displayValue}
                gestureOwner={`${deviceId}:${param}`}
                onGestureEnd={() => {
                    if (mountedRef.current) {
                        setPreview(null);
                    }
                }}
                onChange={(nextValue, isTransient) => {
                    if (isTransient) {
                        setPreview({ deviceId, param, value: nextValue });
                    } else {
                        setPreview(null);
                    }
                    setGlutenParamWithAudio(deviceId, param, nextValue as GlutenPatch[typeof param], isTransient);
                }}
                min={activeRange?.min ?? min}
                max={activeRange?.max ?? max}
                step={step}
                defaultValue={defaultValue}
                size="sm"
                tone="lavender"
                // The visible label is drawn in the sibling below, so the knob
                // carries none of its own — and `RotaryKnob` falls back to the
                // shared "Parameter control" name when given nothing, which is what
                // all eighteen knobs on this panel were called. Naming it here
                // leaves the layout untouched and makes the disabled ones
                // identifiable to anyone not reading the pixels.
                aria-label={label}
                disabled={gate.isInert}
                title={gate.explanation ?? undefined}
            />
            <div className="text-center">
                <div className="text-micro uppercase tracking-[0.2em] text-muted-foreground/60">{label}</div>
                <div className="font-mono text-caption text-foreground/85">{formatValue(displayValue, unit)}</div>
            </div>
        </Stack>
    );
};

