'use client';

import { type ComponentProps, useState } from 'react';

import { Slider as SliderPrimitive } from 'radix-ui';

import { cn } from '#/utils/Styles/cn';

import { useSliderGesture } from './slider-gesture';
import { SliderValueEntry } from './slider-value-entry';

type SliderLookProps =
    | { look?: 'cap'; off?: never }
    | {
          /** A level drawn as a flat bar with no cap, for a list row. */
          look: 'bar';
          /** Quiets the fill of a level that doesn't apply now, which can still be read and set. */
          off?: boolean;
          orientation?: 'horizontal';
          inverted?: never;
      };

type SliderLook = NonNullable<SliderLookProps['look']>;

const CAP_ROOT_CLASS_NAME =
    'data-[disabled]:opacity-50 data-[orientation=horizontal]:min-h-1.5 data-[orientation=vertical]:min-w-1.5';

// The focus line lies inside the root's own box, so that a scrolling list can't clip it.
const BAR_ROOT_CLASS_NAME =
    'h-[26px] cursor-pointer data-[disabled]:cursor-default outline-ring has-[[data-slot=slider-thumb]:focus-visible]:outline-1 has-[[data-slot=slider-thumb]:focus-visible]:-outline-offset-1';

const CAP_TRACK_CLASS_NAME = cn(
    'data-[orientation=horizontal]:h-[3px] data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-[3px]',
    // The 16px thumb box holds the 12px cap 2px in from each end, so the track ends there too.
    'data-[orientation=horizontal]:mx-0.5 data-[orientation=vertical]:my-0.5',
    // A line along the slot, which the fill covers where the slider is filled: in the middle in dark,
    // on the upper or left edge in light, where it is read against the panel.
    'before:absolute before:bg-slider-line forced-colors:before:bg-[CanvasText]',
    'data-[orientation=horizontal]:before:inset-x-0 data-[orientation=horizontal]:before:top-(--slider-line-edge) data-[orientation=horizontal]:before:h-px',
    'data-[orientation=vertical]:before:inset-y-0 data-[orientation=vertical]:before:left-(--slider-line-edge) data-[orientation=vertical]:before:w-px'
);

// Forced colours drop the slot's own colour, so there alone a 1px line marks the empty part.
const BAR_TRACK_CLASS_NAME =
    'h-[3px] w-full forced-colors:before:absolute forced-colors:before:inset-x-0 forced-colors:before:top-px forced-colors:before:h-px forced-colors:before:bg-[CanvasText]';

// A bar draws no cap: its thumb is the unseen target at the fill's end, 24px high.
const LOOK_CLASS_NAMES: Record<SliderLook, { root: string; track: string; thumb: string }> = {
    cap: { root: CAP_ROOT_CLASS_NAME, track: CAP_TRACK_CLASS_NAME, thumb: 'size-4' },
    bar: { root: BAR_ROOT_CLASS_NAME, track: BAR_TRACK_CLASS_NAME, thumb: 'h-6 w-4' },
};

function fillClassName({ look, off, disabled }: { look: SliderLook; off?: boolean; disabled?: boolean }): string {
    const quiet = look === 'bar' && (off === true || disabled === true);
    if (quiet) {
        return 'bg-choice-idle forced-colors:bg-[GrayText]';
    }
    return 'bg-control-fill-patina forced-colors:bg-[Highlight]';
}

type SliderValues = { value?: number[]; defaultValue?: number[]; min: number; max: number };

function computeValues({ value, defaultValue, min, max }: SliderValues): number[] {
    if (value !== null && value !== undefined) {
        return Array.isArray(value) ? value : [value];
    }
    if (defaultValue !== null && defaultValue !== undefined) {
        return Array.isArray(defaultValue) ? defaultValue : [defaultValue];
    }
    // No value provided — single thumb at midpoint
    return [Math.round((min + max) / 2)];
}

function Slider({
    className,
    trackClassName,
    rangeClassName,
    thumbClassName,
    defaultValue,
    value,
    onValueChange,
    onValueCommit,
    onPointerDown,
    onPointerCancel,
    onLostPointerCapture,
    onBlur,
    onKeyDownCapture,
    min = 0,
    max = 100,
    step = 1,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    look = 'cap',
    off,
    ...props
}: ComponentProps<typeof SliderPrimitive.Root> & {
    trackClassName?: string;
    rangeClassName?: string;
    thumbClassName?: string;
} & SliderLookProps) {
    // The primitive refuses presses and keys when disabled, but not a double click or a modified click.
    const locked = look === 'bar' && props.disabled === true;
    const canEdit = onValueChange !== undefined && !locked;

    const _values = computeValues({ value, defaultValue, min, max });
    const gesture = useSliderGesture({
        onValueChange,
        onValueCommit,
        onPointerDown,
        onPointerCancel,
        onLostPointerCapture,
        onBlur,
        onKeyDownCapture,
    });

    return (
        <SliderPrimitive.Root
            data-slot="slider"
            defaultValue={defaultValue}
            value={value}
            min={min}
            max={max}
            step={step}
            className={cn(
                'relative flex min-w-0 w-full touch-none items-center select-none data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-44 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col',
                // The slot is 3px; the strip that answers a click is 6px across a cap slider, the whole row of a bar.
                LOOK_CLASS_NAMES[look].root,
                className
            )}
            {...props}
            {...gesture.rootProps}
        >
            <SliderRail
                look={look}
                off={off}
                disabled={props.disabled}
                trackClassName={trackClassName}
                rangeClassName={rangeClassName}
            />
            {Array.from({ length: _values.length }, (_, thumbIndex) => (
                <SliderThumbNode
                    key={thumbIndex}
                    index={thumbIndex}
                    values={_values}
                    min={min}
                    max={max}
                    defaultValue={defaultValue}
                    canEdit={canEdit}
                    look={look}
                    locked={locked}
                    controlledValue={value?.[thumbIndex]}
                    commitValue={gesture.commitValue}
                    thumbClassName={thumbClassName}
                    vertical={props.orientation === 'vertical'}
                    ariaLabel={ariaLabel}
                    ariaLabelledBy={ariaLabelledBy}
                />
            ))}
        </SliderPrimitive.Root>
    );
}

function SliderRail({
    look,
    off,
    disabled,
    trackClassName,
    rangeClassName,
}: {
    look: SliderLook;
    off?: boolean;
    disabled?: boolean;
    trackClassName?: string;
    rangeClassName?: string;
}) {
    return (
        <SliderPrimitive.Track
            data-slot="slider-track"
            className={cn('relative grow overflow-hidden bg-slider-slot', LOOK_CLASS_NAMES[look].track, trackClassName)}
        >
            <SliderPrimitive.Range
                data-slot="slider-range"
                className={cn(
                    'absolute data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full',
                    fillClassName({ look, off, disabled }),
                    rangeClassName
                )}
            />
        </SliderPrimitive.Track>
    );
}

type SliderThumbNodeProps = {
    index: number;
    values: number[];
    min: number;
    max: number;
    defaultValue?: number[];
    /** Whether the slider reports changes at all; a typed value or a reset needs a listener. */
    canEdit: boolean;
    look: SliderLook;
    /** A disabled bar opens no typed value. */
    locked: boolean;
    /** This thumb's value where the caller holds it; absent on an uncontrolled slider. */
    controlledValue?: number;
    commitValue: (value: number[]) => void;
    thumbClassName?: string;
    vertical: boolean;
    ariaLabel?: string;
    ariaLabelledBy?: string;
};

function SliderThumbNode({
    index,
    values,
    min,
    max,
    defaultValue,
    canEdit,
    look,
    locked,
    controlledValue,
    commitValue,
    thumbClassName,
    vertical,
    ariaLabel,
    ariaLabelledBy,
}: SliderThumbNodeProps) {
    // An uncontrolled slider's `values` stay at their default, so the thumb is asked when typing opens.
    const [opening, setOpening] = useState<{ value: number; text: string } | null>(null);

    const acceptTyped = (typed: number): void => {
        if (!canEdit) {
            return;
        }
        const newVals = [...values];
        newVals[index] = Math.max(min, Math.min(max, typed));
        commitValue(newVals);
    };

    return (
        <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            className={cn(
                'group/thumb relative flex shrink-0 items-center justify-center cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50',
                LOOK_CLASS_NAMES[look].thumb,
                locked && 'cursor-default',
                thumbClassName
            )}
            onPointerDown={(event) => {
                if (event.metaKey || event.ctrlKey) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (defaultValue && canEdit) {
                        commitValue(Array.isArray(defaultValue) ? defaultValue : [defaultValue]);
                    }
                }
            }}
            onDoubleClick={(event) => {
                if (locked) {
                    return;
                }
                const live = Number(event.currentTarget.getAttribute('aria-valuenow'));
                setOpening({ value: live, text: String(live) });
            }}
        >
            {look === 'cap' ? <SliderCap vertical={vertical} /> : null}
            {opening === null ? null : (
                <SliderValueEntry
                    opening={opening}
                    place={{ bar: look === 'bar', value: controlledValue ?? opening.value, min, max }}
                    onAccept={acceptTyped}
                    onClose={() => setOpening(null)}
                />
            )}
        </SliderPrimitive.Thumb>
    );
}

function SliderCap({ vertical }: { vertical: boolean }) {
    return (
        <span
            aria-hidden="true"
            className={cn(
                'daw-cap pointer-events-none relative block rounded-micro transition-shadow group-hover/thumb:ring-2 group-hover/thumb:ring-accent-cyan/25 group-focus-visible/thumb:outline-1 group-focus-visible/thumb:outline-offset-1 group-focus-visible/thumb:outline-ring',
                'shrink-0',
                // The cap turns with the slider, and its line turns with it.
                vertical ? 'daw-cap-line-lying h-3 w-3.5' : 'h-3.5 w-3',
                // Forced colours drop the gradients, so the line is drawn again as a fill, inside the border.
                // The fill keeps the slot's own line from running on through the cap.
                'forced-colors:bg-[Canvas] forced-colors:after:absolute forced-colors:after:bg-[CanvasText]',
                vertical
                    ? 'forced-colors:after:inset-x-0 forced-colors:after:top-[4.5px] forced-colors:after:h-px'
                    : 'forced-colors:after:inset-y-0 forced-colors:after:left-[4.5px] forced-colors:after:w-px'
            )}
        />
    );
}

export { Slider };
