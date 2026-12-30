'use client';

import { type ComponentProps, type CSSProperties, useState } from 'react';

import { Slider as SliderPrimitive } from 'radix-ui';

import { cn } from '#/utils/Styles/cn';

import { useSliderGesture } from './slider-gesture';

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

function fillClassName({ bar, off, disabled }: { bar: boolean; off?: boolean; disabled?: boolean }): string {
    const quiet = bar && (off === true || disabled === true);
    if (quiet) {
        return 'bg-choice-idle forced-colors:bg-[GrayText]';
    }
    return 'bg-control-fill-patina forced-colors:bg-[Highlight]';
}

type EditBoxInput = { bar: boolean; value: number; min: number; max: number };

/** How far along the slider the value lies, from 0 to 1, whatever the value or the bounds. */
function shareOfRange({ value, min, max }: Omit<EditBoxInput, 'bar'>): number {
    if (max === min) {
        return 0;
    }
    return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

/**
 * Where the typed-value box sits on the thumb. A bar covers itself with it: the 16px thumb stops half its width
 * short of each end, so a 48px box shifted left by up to 32px stays inside the row.
 */
function editBoxPlacement({ bar, value, min, max }: EditBoxInput): { className: string; style?: CSSProperties } {
    if (!bar) {
        return { className: '-top-6 left-1/2 -translate-x-1/2' };
    }
    const share = shareOfRange({ value, min, max });
    return { className: 'top-1/2 -translate-y-1/2', style: { left: `${share * -32}px` } };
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
    const bar = look === 'bar';
    // The primitive refuses presses and keys when disabled, but not a double click or a modified click.
    const locked = bar && props.disabled === true;
    const canEdit = onValueChange !== undefined && !locked;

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
                'relative flex min-w-0 w-full touch-none items-center select-none data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-44 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col',
                // The slot is 3px; the strip that answers a click is 6px across a cap slider, the whole row of a bar.
                bar ? BAR_ROOT_CLASS_NAME : CAP_ROOT_CLASS_NAME,
                className
            )}
            {...props}
            {...gesture.rootProps}
        >
            <SliderPrimitive.Track
                data-slot="slider-track"
                className={cn(
                    'relative grow overflow-hidden bg-slider-slot',
                    bar ? BAR_TRACK_CLASS_NAME : CAP_TRACK_CLASS_NAME,
                    trackClassName
                )}
            >
                <SliderPrimitive.Range
                    data-slot="slider-range"
                    className={cn(
                        'absolute data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full',
                        fillClassName({ bar, off, disabled: props.disabled }),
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
                    canEdit={canEdit}
                    bar={bar}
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

function SliderThumbNode({
    index,
    values,
    min,
    max,
    defaultValue,
    canEdit,
    bar,
    locked,
    controlledValue,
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
    bar: boolean;
    /** A disabled bar opens no typed value. */
    locked: boolean;
    /** This thumb's value where the caller holds it; absent on an uncontrolled slider. */
    controlledValue?: number;
    commitValue: (value: number[]) => void;
    thumbClassName?: string;
    vertical: boolean;
    ariaLabel?: string;
    ariaLabelledBy?: string;
}) {
    const [isEditing, setIsEditing] = useState(false);
    const [editVal, setEditVal] = useState('');
    // An uncontrolled slider's `values` stay at their default, so the thumb is asked when typing opens.
    const [openedAt, setOpenedAt] = useState(0);
    const editBox = editBoxPlacement({ bar, value: controlledValue ?? openedAt, min, max });

    return (
        <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            className={cn(
                'group/thumb relative flex shrink-0 items-center justify-center cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50',
                // A bar draws no cap: the thumb is the unseen target at the fill's end, 24px high.
                bar ? 'h-6 w-4' : 'size-4',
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
                setEditVal(String(live));
                setOpenedAt(live);
                setIsEditing(true);
            }}
        >
            {bar ? null : (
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
            )}
            {isEditing ? (
                <input
                    autoFocus
                    className={cn(
                        'daw-floating-surface absolute z-50 w-12 rounded-lg px-1 py-0.5 text-center text-[11px] leading-[15px] text-foreground outline-none ring-1 ring-ring',
                        editBox.className
                    )}
                    style={editBox.style}
                    value={editVal}
                    onChange={(changeEvent) => setEditVal(changeEvent.target.value)}
                    // A press that places the caret or selects a word must not reach the thumb or the slider.
                    onPointerDown={(pointerEvent) => pointerEvent.stopPropagation()}
                    onDoubleClick={(mouseEvent) => mouseEvent.stopPropagation()}
                    // A touch stays with the input it began on, so its drag and release would reach the slider.
                    onPointerMove={(pointerEvent) => pointerEvent.stopPropagation()}
                    onPointerUp={(pointerEvent) => pointerEvent.stopPropagation()}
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
