import { type ComponentProps, type ReactElement, type ReactNode, useId } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type ChamberControlRange } from './proofChamberPanelModel';

/** An arc in the track's colour leaves a dimmed knob a plain grey ring. */
const DIMMED_RING_COLOUR = 'var(--color-knob-track)';

/** Each group's colour, which the rings of its knobs take. */
const GROUP_COLOUR_CLASS_NAME = {
    'First reflections': '[--part-color:var(--color-part-steel)]',
    Start: '[--part-color:var(--color-part-steel)]',
    Tail: '[--part-color:var(--color-part-orange)]',
    Diffusers: '[--part-color:var(--color-part-orange)]',
    Feedback: '[--part-color:var(--color-part-orange)]',
    Character: '[--part-color:var(--color-part-red)]',
    Output: '[--part-color:var(--color-part-lavender)]',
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
            <h3 id={headingId} className="text-xs font-medium leading-4 text-text-name">
                {name}
            </h3>
            {children}
        </section>
    );
};

type DistributiveOmit<TObj, TKey extends PropertyKey> = TObj extends unknown ? Omit<TObj, TKey> : never;

type ChamberKnobProps = DistributiveOmit<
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
                arcColor={reason === null ? undefined : DIMMED_RING_COLOUR}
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
                    fullWidth
                    className="flex daw-quiet-focusable"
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

/** What is set stays readable while it can't be changed, and the other keys take no hover fill. */
function unavailableChoiceClassName(isChosen: boolean): string {
    if (isChosen) {
        return 'daw-quiet-chosen forced-colors:text-[CanvasText]!';
    }
    return 'hover:bg-transparent';
}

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
                            unavailable={reason !== null}
                            className={cn(reason !== null && unavailableChoiceClassName(chosen === option.id))}
                            aria-pressed={chosen === option.id}
                            aria-describedby={reasonId}
                            onClick={() => onChoose(option.id)}
                        >
                            {option.label}
                        </Button>
                    ))}
                </DawKeySlot>
            )}
        </DeviceControlReason>
    </div>
);
