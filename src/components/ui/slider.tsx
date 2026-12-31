'use client';

import { type ComponentProps, type PointerEvent, useRef, useState } from 'react';

import { Slider as SliderPrimitive } from 'radix-ui';

import { isMacPlatform } from '#/utils/platformCapabilities';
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
    bar: { root: BAR_ROOT_CLASS_NAME, track: BAR_TRACK_CLASS_NAME, thumb: 'h-6 w-4 data-[disabled]:cursor-default' },
};

const FILL_CLASS_NAME = 'bg-control-fill-patina forced-colors:bg-[Highlight]';

// A bar quiets by the state the primitive marks on it, which a disabled fieldset sets as well as the prop.
const BAR_DISABLED_FILL_CLASS_NAME = 'data-[disabled]:bg-choice-idle forced-colors:data-[disabled]:bg-[GrayText]';

function fillClassName({ look, off }: { look: SliderLook; off?: boolean }): string {
    if (look === 'cap') {
        return FILL_CLASS_NAME;
    }
    if (off === true) {
        return 'bg-choice-idle forced-colors:bg-[GrayText]';
    }
    return cn(FILL_CLASS_NAME, BAR_DISABLED_FILL_CLASS_NAME);
}

/** A disabled bar takes no typed value and no reset. The thumb and the root both carry the state. */
function refusesEdits(look: SliderLook, element: Element | null): boolean {
    return look === 'bar' && element?.hasAttribute('data-disabled') === true;
}

/**
 * Whether a press resets a bar: a Cmd or Ctrl press anywhere across it, taken before it can set the level under
 * the pointer. One inside the typed-value box belongs to the text there.
 */
function takesBarResetPress(event: PointerEvent<HTMLElement>): boolean {
    const modified = event.metaKey || event.ctrlKey;
    if (!modified || event.target instanceof HTMLInputElement) {
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    // A secondary button, and Ctrl on a Mac, ask for a menu: the level stays where it is.
    if (event.button > 0 || (event.ctrlKey && isMacPlatform())) {
        return false;
    }
    return !refusesEdits('bar', event.currentTarget);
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

type ReadTypedText = (text: string, openedText: string) => number | null;

/** How the typed-value box shows a value and takes it back. */
type SliderTypedText = { print: (value: number) => string } & (
    | {
          /** The slider value the text stands for, or null for text that writes nothing. */
          read: ReadTypedText;
          write?: never;
      }
    | {
          /** For a value the slider's travel can't carry: the caller writes it, and the slider reports nothing. */
          write: (text: string, openedText: string) => void;
          read?: never;
      }
);

/** The box's reader for either way of taking the text. A slider that refuses edits hands nothing to `write`. */
function typedReader(typedText: SliderTypedText, refuses: () => boolean): ReadTypedText {
    return (text, openedText) => {
        if (typedText.write === undefined) {
            return typedText.read(text, openedText);
        }
        if (!refuses()) {
            typedText.write(text, openedText);
        }
        return null;
    };
}

const PLAIN_NUMBER_TEXT: SliderTypedText = {
    print: String,
    read: (text) => {
        // `Number` reads blank text as 0, which would silence a level.
        if (text.trim() === '') {
            return null;
        }
        const num = Number(text);
        return isNaN(num) ? null : num;
    },
};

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
    look = 'cap',
    off,
    typedText = PLAIN_NUMBER_TEXT,
    ...props
}: ComponentProps<typeof SliderPrimitive.Root> & {
    trackClassName?: string;
    rangeClassName?: string;
    thumbClassName?: string;
    /** For a slider whose value is not the figure a person would type. */
    typedText?: SliderTypedText;
} & SliderLookProps) {
    const canEdit = onValueChange !== undefined;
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
    const resetToDefault = (): void => {
        if (defaultValue && canEdit) {
            gesture.commitValue(Array.isArray(defaultValue) ? defaultValue : [defaultValue]);
        }
    };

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
            onPointerDownCapture={(event) => {
                props.onPointerDownCapture?.(event);
                if (look === 'bar' && takesBarResetPress(event)) {
                    resetToDefault();
                }
            }}
        >
            <SliderRail look={look} off={off} trackClassName={trackClassName} rangeClassName={rangeClassName} />
            {Array.from({ length: _values.length }, (_, thumbIndex) => (
                <SliderThumbNode
                    key={thumbIndex}
                    index={thumbIndex}
                    values={_values}
                    min={min}
                    max={max}
                    canEdit={canEdit}
                    look={look}
                    onReset={resetToDefault}
                    controlledValue={value?.[thumbIndex]}
                    commitValue={gesture.commitValue}
                    thumbClassName={thumbClassName}
                    vertical={props.orientation === 'vertical'}
                    ariaLabel={ariaLabel}
                    ariaLabelledBy={ariaLabelledBy}
                    typedText={typedText}
                    ariaValueText={ariaValueText}
                />
            ))}
        </SliderPrimitive.Root>
    );
}

function SliderRail({
    look,
    off,
    trackClassName,
    rangeClassName,
}: {
    look: SliderLook;
    off?: boolean;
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
                    fillClassName({ look, off }),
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
    /** Whether the slider reports changes at all; a typed value needs a listener. */
    canEdit: boolean;
    look: SliderLook;
    onReset: () => void;
    /** This thumb's value where the caller holds it; absent on an uncontrolled slider. */
    controlledValue?: number;
    commitValue: (value: number[]) => void;
    thumbClassName?: string;
    vertical: boolean;
    ariaLabel?: string;
    ariaLabelledBy?: string;
    typedText: SliderTypedText;
    ariaValueText?: string;
};

function SliderThumbNode({
    index,
    values,
    min,
    max,
    canEdit,
    look,
    onReset,
    controlledValue,
    commitValue,
    thumbClassName,
    vertical,
    ariaLabel,
    ariaLabelledBy,
    typedText,
    ariaValueText,
}: SliderThumbNodeProps) {
    const thumbRef = useRef<HTMLSpanElement>(null);
    // An uncontrolled slider's `values` stay at their default, so the thumb is asked when typing opens.
    const [opening, setOpening] = useState<{ value: number; text: string } | null>(null);

    // The box can outlive the state it was opened in, so the thumb is asked again.
    const refusesTyped = (): boolean => !canEdit || refusesEdits(look, thumbRef.current);

    const acceptTyped = (typed: number): void => {
        if (refusesTyped()) {
            return;
        }
        const newVals = [...values];
        newVals[index] = Math.max(min, Math.min(max, typed));
        commitValue(newVals);
    };

    // A key that ends typing removes the box, so focus goes back to the value it was typing.
    const endTypingByKey = (): void => {
        setOpening(null);
        thumbRef.current?.focus();
    };

    return (
        <SliderPrimitive.Thumb
            ref={thumbRef}
            data-slot="slider-thumb"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            aria-valuetext={ariaValueText}
            className={cn(
                'group/thumb relative flex shrink-0 items-center justify-center cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50',
                LOOK_CLASS_NAMES[look].thumb,
                thumbClassName
            )}
            onPointerDown={(event) => {
                if (event.metaKey || event.ctrlKey) {
                    event.preventDefault();
                    event.stopPropagation();
                    onReset();
                }
            }}
            onDoubleClick={(event) => {
                if (refusesEdits(look, event.currentTarget)) {
                    return;
                }
                const live = Number(event.currentTarget.getAttribute('aria-valuenow'));
                setOpening({ value: live, text: typedText.print(live) });
            }}
        >
            {look === 'cap' ? <SliderCap vertical={vertical} /> : null}
            {opening === null ? null : (
                <SliderValueEntry
                    opening={opening}
                    place={{ bar: look === 'bar', value: controlledValue ?? opening.value, min, max }}
                    read={typedReader(typedText, refusesTyped)}
                    onAccept={acceptTyped}
                    onClose={() => setOpening(null)}
                    onEndByKey={endTypingByKey}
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
