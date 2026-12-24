import { type ReactElement, type ReactNode } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { type SixteenLevelsTarget } from '../../../models/SixteenLevelsTarget';

import type { getToasterPadCapabilities } from '../../../useCases/getToasterPadCapabilities';

export type PadCapabilities = ReturnType<typeof getToasterPadCapabilities> | null;

export const SectionCard = ({
    title,
    detail,
    className,
    children,
}: {
    title: string;
    detail?: string;
    className?: string;
    children: ReactNode;
}): ReactElement => (
    <DawPluginSectionCard
        className={cn('toaster-window shrink-0', className)}
        title={title}
        detail={detail}
        titleClassName="text-[var(--color-accent-peach)]/70"
    >
        {children}
    </DawPluginSectionCard>
);

export const Knob = ({
    value,
    label,
    min,
    max,
    step,
    defaultValue,
    onChange,
    readout,
    gestureOwner,
    unavailable = false,
}: {
    value: number;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    onChange: (value: number) => void;
    readout: string;
    gestureOwner?: string;
    unavailable?: boolean;
}): ReactElement => (
    <Stack align="center" gap={1}>
        <RotaryKnob
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size="sm"
            gestureOwner={gestureOwner}
            aria-label={label}
            disabled={unavailable}
            title={unavailable ? `${label} is unavailable for this pad sound` : undefined}
        />
        <div className="text-center">
            <div className="text-[8px] uppercase tracking-[0.2em] text-muted-foreground/60">{label}</div>
            <div className="font-mono text-[9px] text-foreground/85">
                {unavailable ? `Unavailable · ${readout}` : readout}
            </div>
        </div>
    </Stack>
);

export function getEffectiveTarget(target: SixteenLevelsTarget, capabilities: PadCapabilities): SixteenLevelsTarget {
    if ((target === 'tune' && !capabilities?.tune) || (target === 'decay' && !capabilities?.hit)) {
        return 'velocity';
    }
    return target;
}

export function SixteenLevelsTargetSelect({
    value,
    capabilities,
    onChange,
}: {
    value: SixteenLevelsTarget;
    capabilities: PadCapabilities;
    onChange: (target: SixteenLevelsTarget) => void;
}): ReactElement {
    return (
        <DawCompactSelect
            size="panel"
            value={value}
            onChange={(event) => onChange(event.target.value as SixteenLevelsTarget)}
            aria-label="16 Levels target"
        >
            <option value="tune" disabled={!capabilities?.tune}>
                Tune{!capabilities?.tune ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="velocity">Velocity</option>
            <option value="decay" disabled={!capabilities?.hit}>
                Decay{!capabilities?.hit ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="filter">Filter</option>
        </DawCompactSelect>
    );
}
