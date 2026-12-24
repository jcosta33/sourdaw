'use client';

import { type ComponentProps, useState } from 'react';

import { Slider as SliderPrimitive } from 'radix-ui';

import { cn } from '#/utils/Styles/cn';

import { useSliderGesture } from './slider-gesture';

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
    ...props
}: ComponentProps<typeof SliderPrimitive.Root> & {
    trackClassName?: string;
    rangeClassName?: string;
    thumbClassName?: string;
}) {
    const computeValues = (): number[] => {
        if (value !== null && value !== undefined) {
            return Array.isArray(value) ? value : [value];
        }
        if (defaultValue !== null && defaultValue !== undefined) {
            return Array.isArray(defaultValue) ? defaultValue : [defaultValue];
        }
        // No value provided — single thumb at midpoint
        return [Math.round((min + max) / 2)];
    };
    const _values = computeValues();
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
                className
            )}
            {...props}
            {...gesture.rootProps}
        >
            <SliderPrimitive.Track
                data-slot="slider-track"
                className={cn(
                    'relative grow overflow-hidden rounded-full border border-control-rail-edge bg-surface-inset shadow-[inset_0_1px_2px_rgba(0,0,0,0.45)] data-[orientation=horizontal]:h-1.5 data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-1.5',
                    // The slot is black but for its light lower edge, or its right edge when it stands.
                    'data-[orientation=horizontal]:border-t-[var(--color-shadow-edge)] data-[orientation=horizontal]:border-x-[var(--color-shadow-edge)]',
                    'data-[orientation=vertical]:border-y-[var(--color-shadow-edge)] data-[orientation=vertical]:border-l-[var(--color-shadow-edge)]',
                    trackClassName
                )}
            >
                <SliderPrimitive.Range
                    data-slot="slider-range"
                    className={cn(
                        'absolute data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full',
                        '[background:linear-gradient(180deg,var(--color-control-fill-cyan-top)_0%,var(--color-control-fill-cyan-bottom)_100%)]',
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
}) {
    const [isEditing, setIsEditing] = useState(false);
    const [editVal, setEditVal] = useState(String(values[index] ?? 0));

    return (
        <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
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
                    'daw-cap pointer-events-none relative block rounded-micro transition-shadow group-hover/thumb:ring-2 group-hover/thumb:ring-accent-cyan/25 group-focus-visible/thumb:outline-hidden group-focus-visible/thumb:ring-2 group-focus-visible/thumb:ring-ring',
                    // The line marks the value along the axis the thumb travels, and the cap turns with it.
                    "after:absolute after:bg-cap-pointer after:content-['']",
                    vertical
                        ? 'h-1/2 w-7/8 after:inset-x-[2px] after:top-1/2 after:h-px after:-translate-y-1/2'
                        : 'h-7/8 w-1/2 after:inset-y-[2px] after:left-1/2 after:w-px after:-translate-x-1/2'
                )}
            />
            {isEditing ? (
                <input
                    autoFocus
                    className="daw-floating-surface absolute -top-6 left-1/2 z-50 w-12 -translate-x-1/2 rounded-lg px-1 py-0.5 text-center text-[11px] leading-[15px] text-foreground outline-none ring-1 ring-ring"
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
