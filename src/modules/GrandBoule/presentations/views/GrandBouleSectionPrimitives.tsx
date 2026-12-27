import { type ReactElement } from 'react';

import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';

export const SectionCard = ({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string;
    children: ReactElement | ReactElement[];
}): ReactElement => (
    <DawPluginSectionCard
        className="grand-boule-window min-w-0 gap-2 p-2.5"
        title={title}
        detail={detail}
        titleClassName="text-xs text-foreground"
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
}: {
    value: number;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    // `RotaryKnob` reports a drag with `isTransient: true` and the release with
    // `false`. This wrapper declared a one-argument `onChange` and so discarded the
    // flag, which left the Mix knobs with no gesture boundary to commit on.
    onChange: (value: number, isTransient?: boolean) => void;
    readout: string;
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
            aria-label={label}
        />
        <div className="text-center">
            <div className="text-micro uppercase tracking-wider text-muted-foreground/80">{label}</div>
            <div className="font-mono text-caption text-foreground/85">{readout}</div>
        </div>
    </Stack>
);
