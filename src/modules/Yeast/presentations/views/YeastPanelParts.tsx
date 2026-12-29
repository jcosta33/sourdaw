import { type ComponentProps, type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';

export const YeastChip = ({
    tone = 'rose',
    size = 'xs',
    shape = 'soft',
    caps = false,
    ...props
}: ComponentProps<typeof DawPluginChip>): ReactElement => (
    <DawPluginChip tone={tone} size={size} shape={shape} caps={caps} {...props} />
);

export const YeastKnob = ({ tone = 'rose', ...props }: ComponentProps<typeof RotaryKnob>): ReactElement => (
    <RotaryKnob tone={tone} {...props} />
);

/** Render the value readout: percent units scale to 0-100, everything else keeps its raw magnitude. */
function formatKnobReadout(value: number, unit: string, step: number): string {
    if (unit === '%') {
        return `${Math.round(value * 100)}%`;
    }
    return `${value.toFixed(step >= 1 ? 0 : 1)}${unit}`;
}

export const KnobCol = ({
    label,
    value,
    onChange,
    min,
    max,
    step,
    unit,
    defaultValue,
}: {
    label: string;
    value: number;
    onChange: (v: number, isTransient?: boolean) => void;
    min: number;
    max: number;
    /** Quantization step. Integer-domain params (octave count, velocity) must pass 1 — the
     *  worker rounds them (Arpeggiator.ts setParam), so a fractional commit here would store
     *  a value the audio thread silently disagrees with. */
    step: number;
    unit: string;
    /** Compiled default for this param — alt-click/double-click resets here, not to the live value. */
    defaultValue: number;
}): ReactElement => (
    <Stack align="center" gap={1}>
        <span className="text-micro text-muted-foreground uppercase tracking-widest">{label}</span>
        <YeastKnob
            aria-label={label}
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size="md"
        />
        <span className="text-nano text-muted-foreground font-mono">{formatKnobReadout(value, unit, step)}</span>
    </Stack>
);
