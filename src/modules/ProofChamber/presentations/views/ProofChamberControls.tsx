import { type ComponentProps, type ReactElement, type ReactNode, useId } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type ChamberControlRange } from './proofChamberPanelModel';

/** The group's colour, or the device's own outside a group. */
const LIVE_RING_COLOUR = 'var(--c, var(--color-device-dutch-oven))';
/** An arc in the track's colour leaves a dimmed knob a plain grey ring. */
const DIMMED_RING_COLOUR = 'var(--color-knob-track)';

/** Each group's colour, which its knobs read as `--c`. */
const GROUP_COLOUR_CLASS_NAME = {
    'First reflections': '[--c:var(--color-dutch-oven-reflections)]',
    Tail: '[--c:var(--color-dutch-oven-tail)]',
    Character: '[--c:var(--color-dutch-oven-character)]',
    Output: '[--c:var(--color-dutch-oven-output)]',
} as const;

export const ChamberGroup = ({
    name,
    children,
}: {
    name: keyof typeof GROUP_COLOUR_CLASS_NAME;
    children: ReactNode;
}): ReactElement => {
    const headingId = useId();

    return (
        <section aria-labelledby={headingId} className={cn('flex min-w-0 flex-col', GROUP_COLOUR_CLASS_NAME[name])}>
            <h3 id={headingId} className="text-xs font-medium leading-4 text-text-primary">
                {name}
            </h3>
            {children}
        </section>
    );
};

type ChamberKnobProps = Omit<
    ComponentProps<typeof DeviceKnob>,
    'arcColor' | 'disabled' | 'dimmed' | 'aria-describedby'
> & {
    /** Why the knob has no effect now, or null while it has one. */
    reason: string | null;
    /** Selected-engine travel; `min`/`max` remain the persisted parameter domain. */
    activeRange?: ChamberControlRange;
};

/** A knob that, while it has no effect, dims, refuses input and keeps the reason with it. */
export const ChamberKnob = ({ reason, activeRange, min, max, ...knobProps }: ChamberKnobProps): ReactElement => (
    <DeviceControlReason reason={reason}>
        {(reasonId) => (
            <DeviceKnob
                {...knobProps}
                arcColor={reason === null ? LIVE_RING_COLOUR : DIMMED_RING_COLOUR}
                min={activeRange?.min ?? min}
                max={activeRange?.max ?? max}
                disabled={reason !== null}
                dimmed={reason !== null}
                aria-describedby={reasonId}
            />
        )}
    </DeviceControlReason>
);

/** An on/off key. While it has no effect it reads as off, stays focusable, says why and writes nothing. */
export const ChamberLampKey = ({
    name,
    isOn,
    reason,
    onToggle,
}: {
    name: string;
    isOn: boolean;
    reason: string | null;
    onToggle: () => void;
}): ReactElement => (
    // The column stretches the reason's wrapper, so the key fills its place.
    <div className="flex flex-col">
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <Button
                    type="button"
                    size="panel"
                    className="flex aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                    aria-pressed={reason === null && isOn}
                    aria-disabled={reason !== null || undefined}
                    aria-describedby={reasonId}
                    onClick={() => {
                        if (reason === null) {
                            onToggle();
                        }
                    }}
                >
                    {name}
                </Button>
            )}
        </DeviceControlReason>
    </div>
);

/** One choice among a line of keys. While it has no effect the keys stay focusable, say why and write nothing. */
export const ChamberPickOne = ({
    name,
    options,
    chosen,
    reason,
    onChoose,
}: {
    name: string;
    options: readonly { readonly id: number; readonly label: string }[];
    chosen: number;
    reason: string | null;
    onChoose: (id: number) => void;
}): ReactElement => (
    <div className="flex min-w-0 flex-col">
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <DawKeySlot size="panel" fullWidth role="group" aria-label={name}>
                    {options.map((option) => (
                        <Button
                            key={option.id}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                            aria-pressed={chosen === option.id}
                            aria-disabled={reason !== null || undefined}
                            aria-describedby={reasonId}
                            onClick={() => {
                                if (reason === null) {
                                    onChoose(option.id);
                                }
                            }}
                        >
                            {option.label}
                        </Button>
                    ))}
                </DawKeySlot>
            )}
        </DeviceControlReason>
    </div>
);
