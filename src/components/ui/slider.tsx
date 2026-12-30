'use client';

import { type ComponentProps, useState } from 'react';

import { Slider as SliderPrimitive } from 'radix-ui';

import { cn } from '#/utils/Styles/cn';

import { useSliderGesture } from './slider-gesture';

function computeValues(
    value: number[] | undefined,
    defaultValue: number[] | undefined,
    min: number,
    max: number
): number[] {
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
    'aria-valuetext': ariaValueText,
    ...props
}: ComponentProps<typeof SliderPrimitive.Root> & {
    trackClassName?: string;
    rangeClassName?: string;
    thumbClassName?: string;
}) {
    const _values = computeValues(value, defaultValue, min, max);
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
                'relative flex min-w-0 w-full touch-none items-center select-none data-[disabled]:opacity-50 data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-44 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col',
                // The slot is 3px; the strip that answers a click is 6px across it.
                'data-[orientation=horizontal]:min-h-1.5 data-[orientation=vertical]:min-w-1.5',
                className
            )}
            {...props}
            {...gesture.rootProps}
        >
            <SliderPrimitive.Track
                data-slot="slider-track"
                className={cn(
                    'relative grow overflow-hidden bg-slider-slot data-[orientation=horizontal]:h-[3px] data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-[3px]',
                    // The 16px thumb box holds the 12px cap 2px in from each end, so the track ends there too.
                    'data-[orientation=horizontal]:mx-0.5 data-[orientation=vertical]:my-0.5',
                    // A line along the slot, which the fill covers where the slider is filled: in the middle in dark,
                    // on the upper or left edge in light, where it is read against the panel.
                    'before:absolute before:bg-slider-line forced-colors:before:bg-[CanvasText]',
                    'data-[orientation=horizontal]:before:inset-x-0 data-[orientation=horizontal]:before:top-(--slider-line-edge) data-[orientation=horizontal]:before:h-px',
                    'data-[orientation=vertical]:before:inset-y-0 data-[orientation=vertical]:before:left-(--slider-line-edge) data-[orientation=vertical]:before:w-px',
                    trackClassName
                )}
            >
                <SliderPrimitive.Range
                    data-slot="slider-range"
                    className={cn(
                        'absolute data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full',
                        'bg-control-fill-patina forced-colors:bg-[Highlight]',
                        rangeClassName
                    )}
                />
            </SliderPrimitive.Track>
            {Array.from({ length: _values.length }, (_, thumbIndex) => (
                <SliderThumbNode
                    key={thumbIndex}
                    index={thumbIndex}
                    values={_values}
                    min={min}
                    max={max}
                    defaultValue={defaultValue}
                    canEdit={onValueChange !== undefined}
                    commitValue={gesture.commitValue}
                    thumbClassName={thumbClassName}
                    vertical={props.orientation === 'vertical'}
                    ariaLabel={ariaLabel}
                    ariaLabelledBy={ariaLabelledBy}
                    ariaValueText={ariaValueText}
                />
            ))}
        </SliderPrimitive.Root>
    );
}

function SliderThumbNode({
    index,
    values,
    min,
    max,
    defaultValue,
    canEdit,
    commitValue,
    thumbClassName,
    vertical,
    ariaLabel,
    ariaLabelledBy,
    ariaValueText,
}: {
    index: number;
    values: number[];
    min: number;
    max: number;
    defaultValue?: number[];
    /** Whether the slider reports changes at all; a typed value or a reset needs a listener. */
    canEdit: boolean;
    commitValue: (value: number[]) => void;
    thumbClassName?: string;
    vertical: boolean;
    ariaLabel?: string;
    ariaLabelledBy?: string;
    ariaValueText?: string;
}) {
    const [isEditing, setIsEditing] = useState(false);
    const [editVal, setEditVal] = useState(String(values[index] ?? 0));

    return (
        <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            aria-valuetext={ariaValueText}
            className={cn(
                'group/thumb relative flex size-4 shrink-0 items-center justify-center cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50',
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
            onDoubleClick={() => {
                setEditVal(String(values[index] ?? 0));
                setIsEditing(true);
            }}
        >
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
            {isEditing ? (
                <input
                    autoFocus
                    className="daw-floating-surface absolute -top-6 left-1/2 z-50 w-12 -translate-x-1/2 rounded-[5px] px-1 py-0.5 text-center text-[11px] leading-[15px] text-foreground outline-none ring-1 ring-ring"
                    value={editVal}
                    onChange={(changeEvent) => setEditVal(changeEvent.target.value)}
                    onBlur={() => setIsEditing(false)}
                    onKeyDown={(keyEvent) => {
                        if (keyEvent.nativeEvent.isComposing) {
                            return;
                        }
                        if (keyEvent.key === 'Enter') {
                            const num = Number(editVal);
                            if (!isNaN(num) && canEdit) {
                                const newVals = [...values];
                                newVals[index] = Math.max(min, Math.min(max, num));
                                commitValue(newVals);
                            }
                            setIsEditing(false);
                        }
                        if (keyEvent.key === 'Escape') {
                            setIsEditing(false);
                        }
                        keyEvent.stopPropagation();
                    }}
                />
            ) : null}
        </SliderPrimitive.Thumb>
    );
}

export { Slider };
