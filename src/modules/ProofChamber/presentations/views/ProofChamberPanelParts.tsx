import { type ComponentProps, type ReactElement, type ReactNode } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';

import { type ChamberControlGate } from '../../models/ProofChamberAlgorithmGating';

import { type ChamberControlRange } from './proofChamberPanelModel';

export function SectionCard({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string;
    children: ReactNode;
}): ReactElement {
    return (
        <DawPluginSectionCard
            className="proof-chamber-window min-w-0 shrink-0"
            aria-label={title}
            title={title}
            detail={detail ? <ChamberLed>{detail}</ChamberLed> : undefined}
            detailMode="badge"
            titleClassName="text-[var(--color-accent-amber)]"
        >
            {children}
        </DawPluginSectionCard>
    );
}

export const ChamberChip = ({
    tone = 'cyan',
    size = 'sm',
    shape = 'soft',
    caps = false,
    ...props
}: ComponentProps<typeof DawPluginChip>): ReactElement => (
    <DawPluginChip tone={tone} size={size} shape={shape} caps={caps} {...props} />
);

export const ChamberLed = ({ tone = 'cyan', ...props }: ComponentProps<typeof DawPluginLed>): ReactElement => (
    <DawPluginLed tone={tone} {...props} />
);

export const ShimmerStatusLed = ({ active, gate }: { active: boolean; gate: ChamberControlGate }): ReactElement => {
    if (!active) {
        return <ChamberLed>Shimmer off</ChamberLed>;
    }
    if (gate.isInert) {
        return (
            <ChamberLed tone="neutral" title={gate.explanation ?? undefined}>
                Shimmer inactive
            </ChamberLed>
        );
    }
    return <ChamberLed>Shimmer on</ChamberLed>;
};

/**
 * A chip that refuses its write while the live algorithm cannot hear the
 * parameter behind it.
 *
 * `aria-disabled` rather than the `disabled` attribute: a disabled chip here is
 * always carrying a `title` that explains itself, and the HTML attribute would
 * take the chip out of the tab order and out of a screen reader's reach, which
 * would leave a keyboard user with a control that is dead *and* silent about
 * why. The click handler is guarded rather than removed so the refusal is the
 * component's behaviour and not an accident of how the parent spelled a prop.
 */
export const GatedChip = ({
    gate,
    onClick,
    ...props
}: ComponentProps<typeof DawPluginChip> & { gate: ChamberControlGate }): ReactElement => (
    <ChamberChip
        {...props}
        aria-disabled={gate.isInert || undefined}
        title={gate.explanation ?? undefined}
        onClick={(event) => {
            if (gate.isInert) {
                return;
            }
            onClick?.(event);
        }}
    />
);

export function KnobCell({
    label,
    value,
    onChange,
    min,
    max,
    step,
    defaultValue,
    size,
    readout,
    readoutClassName = 'text-text-secondary',
    bipolar,
    gate,
    activeRange,
    compact = false,
}: {
    label: string;
    value: number;
    onChange: (value: number) => void;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    size: 'sm' | 'md' | 'lg' | 'xl';
    readout?: string;
    readoutClassName?: string;
    bipolar?: boolean;
    gate: ChamberControlGate;
    /** Selected-engine travel; `min`/`max` remain the persisted parameter domain. */
    activeRange?: ChamberControlRange;
    compact?: boolean;
}): ReactElement {
    return (
        <Stack
            align="center"
            gap={1}
            className={
                compact
                    ? 'min-w-0 px-1 py-1.5'
                    : 'min-w-0 rounded-xl border border-white/8 bg-[var(--color-bg-panelInset)] px-1 py-1.5 shadow-[var(--shadow-elevation-inset)]'
            }
        >
            <RotaryKnob
                value={value}
                onChange={onChange}
                min={activeRange?.min ?? min}
                max={activeRange?.max ?? max}
                step={step}
                defaultValue={defaultValue}
                size={size}
                bipolar={bipolar}
                tone="amber"
                // The visible label is drawn in the sibling below, so the knob
                // itself has none — and `RotaryKnob` falls back to the shared
                // "Parameter control" name when it is given nothing, which is
                // what every knob on this panel was called. Naming it here
                // rather than passing `label` keeps the layout as it was.
                aria-label={label}
                disabled={gate.isInert}
                title={gate.explanation ?? undefined}
            />
            <div className="text-center text-[8px] uppercase tracking-[0.12em] text-text-secondary">{label}</div>
            {readout ? <div className={`font-mono text-[9px] ${readoutClassName}`}>{readout}</div> : null}
        </Stack>
    );
}
