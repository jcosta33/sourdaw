'use client';

import {
    type ComponentProps,
    type PointerEvent,
    type RefObject,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { Slider as SliderPrimitive } from 'radix-ui';

import { isMacPlatform } from '#/utils/platformCapabilities';
import { cn } from '#/utils/Styles/cn';
import { isDomElement, isHtmlInputElement } from '#/utils/UI/domRealm';

import { useSliderGesture } from './slider-gesture';
import { type SliderEntryHandle, SliderValueEntry } from './slider-value-entry';

type SliderLookProps =
    | { look?: 'cap'; off?: never }
    | {
          /** A level drawn as a flat bar with no cap, for a list row. */
          look: 'bar';
          /** Quiets the fill of a level that doesn't apply now, which can still be read and set. */
          off?: boolean;
          orientation?: 'horizontal';
          inverted?: never;
      }
    | {
          /** A level set by a cap lying across a groove, which shows no fill. */
          look: 'fader';
          off?: never;
          orientation?: 'horizontal';
          inverted?: never;
      };

type SliderLook = NonNullable<SliderLookProps['look']>;

const CAP_ROOT_CLASS_NAME =
    'data-[disabled]:opacity-50 data-[orientation=horizontal]:min-h-1.5 data-[orientation=vertical]:min-w-1.5';

// The focus line lies inside the root's own box, so that a scrolling list can't clip it.
const BAR_ROOT_CLASS_NAME =
    'h-[26px] cursor-pointer data-[disabled]:cursor-default outline-ring has-[[data-slot=slider-thumb]:focus-visible]:outline-1 has-[[data-slot=slider-thumb]:focus-visible]:-outline-offset-1';

// The minimum width keeps the row wider than the cap: in a narrower one the travel, and so the values, would invert.
const FADER_ROOT_CLASS_NAME =
    'h-7 min-w-14 cursor-pointer data-[disabled]:cursor-default outline-ring has-[[data-slot=slider-thumb]:focus-visible]:outline-1 has-[[data-slot=slider-thumb]:focus-visible]:outline-offset-2';

const CAP_TRACK_CLASS_NAME = cn(
    'bg-slider-slot',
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
    'h-[3px] w-full bg-slider-slot forced-colors:before:absolute forced-colors:before:inset-x-0 forced-colors:before:top-px forced-colors:before:h-px forced-colors:before:bg-[CanvasText]';

const FADER_TRACK_CLASS_NAME =
    'daw-fader-slot h-1 w-full rounded-micro forced-colors:data-[disabled]:border-[GrayText]';

type SliderLookStyle = {
    root: string;
    track: string;
    thumb: string;
    /** The thumb's width where the whole row is the control; absent where only the drawn parts are. */
    rowThumbWidth?: number;
    /** Set where the cap must stay under the pointer that holds it, from one end of the travel to the other. */
    thumbAlignment?: 'edge';
};

// A bar draws no cap: its thumb is the unseen target at the fill's end, 24px high.
const LOOKS: Record<SliderLook, SliderLookStyle> = {
    cap: { root: CAP_ROOT_CLASS_NAME, track: CAP_TRACK_CLASS_NAME, thumb: 'size-4' },
    bar: {
        root: BAR_ROOT_CLASS_NAME,
        track: BAR_TRACK_CLASS_NAME,
        thumb: 'h-6 w-4 data-[disabled]:cursor-default',
        rowThumbWidth: 16,
    },
    fader: {
        root: FADER_ROOT_CLASS_NAME,
        track: FADER_TRACK_CLASS_NAME,
        thumb: 'h-[22px] w-7 data-[disabled]:cursor-default',
        rowThumbWidth: 28,
        thumbAlignment: 'edge',
    },
};

const FILL_CLASS_NAME = 'bg-(--part-color,var(--color-control-fill-patina)) forced-colors:bg-[Highlight]';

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

function answersAcrossRow(look: SliderLook): boolean {
    return LOOKS[look].rowThumbWidth !== undefined;
}

/** Whether an element lies inside a disabled fieldset, outside that fieldset's first legend. */
function isInsideDisabledFieldset(element: Element): boolean {
    let fieldset = element.closest('fieldset');
    while (fieldset !== null) {
        if (fieldset.disabled) {
            const firstLegend = Array.from(fieldset.children).find((child) => child.tagName === 'LEGEND');
            if (!firstLegend?.contains(element)) {
                return true;
            }
        }
        fieldset = fieldset.parentElement?.closest('fieldset') ?? null;
    }
    return false;
}

/** Whether a slider or thumb is disabled, whether by its prop or by an enclosing disabled fieldset. */
function isDisabled(element: Element | null): boolean {
    if (element === null) {
        return false;
    }
    return element.hasAttribute('data-disabled') || isInsideDisabledFieldset(element);
}

/** A secondary button, and Ctrl on a Mac, ask for a menu: the level stays where it is. */
function asksForMenu(event: PointerEvent<HTMLElement>): boolean {
    return event.button > 0 || (event.ctrlKey && isMacPlatform());
}

/**
 * Whether a press resets the slider: a Cmd or Ctrl press anywhere across its row, taken before it can set the
 * level under the pointer. One inside the typed-value box belongs to the text there.
 */
function takesRowResetPress(look: SliderLook, event: PointerEvent<HTMLElement>): boolean {
    const modified = event.metaKey || event.ctrlKey;
    if (!answersAcrossRow(look) || !modified || isHtmlInputElement(event.target)) {
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (asksForMenu(event)) {
        return false;
    }
    return !isDisabled(event.currentTarget);
}

/** Whether a Cmd or Ctrl press that asks for no menu landed on a thumb, which resets every look. */
function pressesThumbToReset(event: PointerEvent<HTMLElement>): boolean {
    const modified = event.metaKey || event.ctrlKey;
    const { target } = event;
    if (!modified || asksForMenu(event)) {
        return false;
    }
    return isDomElement(target) && target.closest('[data-slot="slider-thumb"]') !== null;
}

/**
 * A Cmd or Ctrl press on the thumb reaches neither the drag nor the rest of the slider, and resets unless it asks
 * for a menu.
 */
function resetOnThumbPress(event: PointerEvent<HTMLElement>, reset: () => void): void {
    if (!event.metaKey && !event.ctrlKey) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!asksForMenu(event) && !isDisabled(event.currentTarget)) {
        reset();
    }
}

/**
 * Ends typing for a press outside the typed-value box, and says whether that is all the press does. A reset drops
 * the text and goes on to reset; any other primary press takes the typed value and stops there.
 */
function spendsPressOnTyping(
    entry: SliderEntryHandle | null,
    event: PointerEvent<HTMLElement>,
    { resets }: { resets: boolean }
): boolean {
    if (entry === null || isHtmlInputElement(event.target)) {
        return false;
    }
    if (resets) {
        entry.end({ accept: false });
        return false;
    }
    if (event.button !== 0) {
        return false;
    }
    entry.end({ accept: true });
    event.preventDefault();
    event.stopPropagation();
    return true;
}

type PressCaptureProps = Pick<
    ComponentProps<typeof SliderPrimitive.Root>,
    'onPointerDownCapture' | 'onPointerMoveCapture' | 'onPointerUpCapture'
>;

/** Takes each press before the slider does: a reset of a whole row, or a press that only ends typing. */
function useSliderPress({
    look,
    entryRef,
    canReset,
    reset,
    handlers,
}: {
    look: SliderLook;
    entryRef?: RefObject<SliderEntryHandle | null>;
    canReset: boolean;
    reset: () => void;
    handlers: PressCaptureProps;
}) {
    // The one box open on this slider, on whichever thumb.
    const ownEntryRef = useRef<SliderEntryHandle>(null);
    const openEntryRef = entryRef ?? ownEntryRef;
    // A touch stays with the element it began on, so a spent press is kept from the slider until it lifts.
    const spentPointerRef = useRef<number | null>(null);

    const captureProps: PressCaptureProps = {
        onPointerDownCapture: (event) => {
            handlers.onPointerDownCapture?.(event);
            const takesRowReset = takesRowResetPress(look, event);
            // Where the whole row answers, a press on its thumb is the row's to judge: a menu press resets nothing.
            const resetsThumb =
                !answersAcrossRow(look) && !isDisabled(event.currentTarget) && pressesThumbToReset(event);
            const resets = canReset && (takesRowReset || resetsThumb);
            const spent = spendsPressOnTyping(openEntryRef.current, event, { resets });
            spentPointerRef.current = spent ? event.pointerId : null;
            if (takesRowReset) {
                reset();
            }
            // The slider starts no slide for a prevented press. One in the typed-value box still places the caret.
            if (asksForMenu(event) && !isHtmlInputElement(event.target)) {
                event.preventDefault();
            }
        },
        onPointerMoveCapture: (event) => {
            handlers.onPointerMoveCapture?.(event);
            // A release outside the slider goes unheard: a move with no button held shows the press is over.
            if (event.buttons === 0) {
                spentPointerRef.current = null;
            }
            if (spentPointerRef.current === event.pointerId) {
                event.stopPropagation();
            }
        },
        onPointerUpCapture: (event) => {
            handlers.onPointerUpCapture?.(event);
            if (spentPointerRef.current === event.pointerId) {
                spentPointerRef.current = null;
                event.stopPropagation();
            }
        },
    };
    return { entryRef: openEntryRef, captureProps };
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

/** The box's text, taken either way. A slider that refuses edits hands nothing to `write`. */
function readTyped(typedText: SliderTypedText, refused: boolean, text: string, openedText: string): number | null {
    if (typedText.write === undefined) {
        return typedText.read(text, openedText);
    }
    if (!refused) {
        typedText.write(text, openedText);
    }
    return null;
}

const PLAIN_NUMBER_TEXT: SliderTypedText = {
    print: String,
    read: (text) => {
        // `Number` reads blank text as 0, which would silence a level.
        if (text.trim() === '') {
            return null;
        }
        const num = Number(text.replaceAll('−', '-'));
        return isNaN(num) ? null : num;
    },
};

type SliderProps = ComponentProps<typeof SliderPrimitive.Root> & {
    trackClassName?: string;
    rangeClassName?: string;
    thumbClassName?: string;
    /** For a slider whose value is not the figure a person would type. */
    typedText?: SliderTypedText;
    /** For a caller that takes a press before the slider sees it, and so ends typing itself. */
    entryRef?: RefObject<SliderEntryHandle | null>;
} & SliderLookProps;

function assignSliderRootRef(
    node: HTMLSpanElement | null,
    ownRef: RefObject<HTMLSpanElement | null>,
    forwardedRef?: ComponentProps<typeof SliderPrimitive.Root>['ref']
): void {
    ownRef.current = node;
    if (typeof forwardedRef === 'function') {
        forwardedRef(node);
    } else if (forwardedRef !== undefined && forwardedRef !== null) {
        forwardedRef.current = node;
    }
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
    'aria-describedby': ariaDescribedBy,
    'aria-valuetext': ariaValueText,
    look = 'cap',
    off,
    typedText = PLAIN_NUMBER_TEXT,
    entryRef,
    ref,
    ...props
}: SliderProps) {
    const rootRef = useRef<HTMLSpanElement>(null);
    const canEdit = onValueChange !== undefined;
    const _values = computeValues({ value, defaultValue, min, max });
    const gesture = useSliderGesture({
        elementRef: rootRef,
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
    const press = useSliderPress({
        look,
        entryRef,
        canReset: canEdit && defaultValue !== undefined,
        reset: resetToDefault,
        handlers: props,
    });

    return (
        <SliderPrimitive.Root
            data-slot="slider"
            defaultValue={defaultValue}
            value={value}
            min={min}
            max={max}
            step={step}
            thumbAlignment={LOOKS[look].thumbAlignment}
            className={cn(
                'relative flex min-w-0 w-full touch-none items-center select-none data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-44 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col',
                // A click is answered 6px across a cap slider, and over the whole row of a bar or a fader.
                LOOKS[look].root,
                className
            )}
            {...props}
            ref={(node) => assignSliderRootRef(node, rootRef, ref)}
            {...gesture.rootProps}
            {...press.captureProps}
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
                    disabled={props.disabled === true}
                    onReset={resetToDefault}
                    controlledValue={value?.[thumbIndex]}
                    commitValue={gesture.commitValue}
                    thumbClassName={thumbClassName}
                    vertical={props.orientation === 'vertical'}
                    ariaLabel={ariaLabel}
                    ariaLabelledBy={ariaLabelledBy}
                    ariaDescribedBy={ariaDescribedBy}
                    typedText={typedText}
                    ariaValueText={ariaValueText}
                    entryRef={press.entryRef}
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
            className={cn('relative grow overflow-hidden', LOOKS[look].track, trackClassName)}
        >
            {look === 'fader' ? null : (
                <SliderPrimitive.Range
                    data-slot="slider-range"
                    className={cn(
                        'absolute data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full',
                        fillClassName({ look, off }),
                        rangeClassName
                    )}
                />
            )}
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
    disabled: boolean;
    onReset: () => void;
    /** This thumb's value where the caller holds it; absent on an uncontrolled slider. */
    controlledValue?: number;
    commitValue: (value: number[]) => void;
    thumbClassName?: string;
    vertical: boolean;
    ariaLabel?: string;
    ariaLabelledBy?: string;
    ariaDescribedBy?: string;
    typedText: SliderTypedText;
    ariaValueText?: string;
    entryRef: RefObject<SliderEntryHandle | null>;
};

function useSliderValueOpening({
    thumbRef,
    disabled,
    typedText,
}: {
    thumbRef: RefObject<HTMLSpanElement | null>;
    disabled: boolean;
    typedText: SliderTypedText;
}) {
    const [opening, setOpening] = useState<{ value: number; text: string } | null>(null);
    const isOpen = opening !== null;
    const close = (): void => setOpening(null);
    const closeFromObserver = useEffectEvent(close);

    if (disabled && isOpen) {
        setOpening(null);
    }

    useLayoutEffect(() => {
        const thumb = thumbRef.current;
        if (!isOpen || thumb === null) {
            return undefined;
        }
        const observer = new MutationObserver(() => {
            if (isDisabled(thumb)) {
                closeFromObserver();
            }
        });
        observer.observe(thumb, { attributes: true, attributeFilter: ['data-disabled'] });
        return () => observer.disconnect();
    }, [thumbRef, isOpen]);

    const openFromThumb = (thumb: Element): void => {
        if (disabled || isDisabled(thumb)) {
            return;
        }
        // An uncontrolled slider's `values` stay at their default, so the thumb is asked when typing opens.
        const live = Number(thumb.getAttribute('aria-valuenow'));
        setOpening({ value: live, text: typedText.print(live) });
    };

    return { opening, openFromThumb, close };
}

function SliderThumbNode({
    index,
    values,
    min,
    max,
    canEdit,
    look,
    disabled,
    onReset,
    controlledValue,
    commitValue,
    thumbClassName,
    vertical,
    ariaLabel,
    ariaLabelledBy,
    ariaDescribedBy,
    typedText,
    ariaValueText,
    entryRef,
}: SliderThumbNodeProps) {
    const thumbRef = useRef<HTMLSpanElement>(null);
    const typing = useSliderValueOpening({ thumbRef, disabled, typedText });

    // The box can outlive the state it was opened in, so the thumb is asked again.
    const refusesTyped = (): boolean => !canEdit || disabled || isDisabled(thumbRef.current);

    const acceptTyped = (typed: number): void => {
        if (refusesTyped()) {
            return;
        }
        const newVals = [...values];
        newVals[index] = Math.max(min, Math.min(max, typed));
        commitValue(newVals);
    };

    // Ending typing in place removes the box, so focus goes back to the value it was typing.
    const handBackFocus = (): void => {
        typing.close();
        thumbRef.current?.focus();
    };

    return (
        <SliderPrimitive.Thumb
            ref={thumbRef}
            data-slot="slider-thumb"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            aria-describedby={ariaDescribedBy}
            aria-valuetext={ariaValueText}
            className={cn(
                'group/thumb relative flex shrink-0 items-center justify-center cursor-pointer outline-none disabled:pointer-events-none disabled:opacity-50',
                LOOKS[look].thumb,
                thumbClassName
            )}
            onPointerDown={(event) => resetOnThumbPress(event, onReset)}
            onDoubleClick={(event) => {
                // A modified double click has already reset on its presses.
                if (event.metaKey || event.ctrlKey) {
                    return;
                }
                typing.openFromThumb(event.currentTarget);
            }}
        >
            {look === 'cap' ? <SliderCap vertical={vertical} /> : null}
            {look === 'fader' ? <LyingFaderCap /> : null}
            {typing.opening === null ? null : (
                <SliderValueEntry
                    handleRef={entryRef}
                    aria-label={ariaLabel}
                    aria-labelledby={ariaLabelledBy}
                    opening={typing.opening}
                    place={{
                        rowThumbWidth: LOOKS[look].rowThumbWidth,
                        value: controlledValue ?? typing.opening.value,
                        min,
                        max,
                    }}
                    read={(text, openedText) => readTyped(typedText, refusesTyped(), text, openedText)}
                    onAccept={acceptTyped}
                    onClose={typing.close}
                    onHandBack={handBackFocus}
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

function LyingFaderCap() {
    return (
        <span
            aria-hidden="true"
            className={cn(
                'daw-fader-cap-lying pointer-events-none relative block size-full rounded-micro',
                // The thumb carries the state, which a disabled fieldset sets as well as the prop.
                'group-data-[disabled]/thumb:[--fader-line:var(--color-fader-mark)]',
                // A veil of the panel's ground fades the cap without letting the groove show through it.
                'group-data-[disabled]/thumb:[--fader-veil:color-mix(in_srgb,var(--color-bg-panel)_50%,transparent)]',
                // Forced colours drop the gradients, so the line is drawn again as a fill, inside the border.
                'forced-colors:bg-[Canvas] forced-colors:after:absolute forced-colors:after:inset-y-0 forced-colors:after:left-[12.5px] forced-colors:after:w-px forced-colors:after:bg-[CanvasText]',
                'forced-colors:group-data-[disabled]/thumb:border-[GrayText] forced-colors:group-data-[disabled]/thumb:after:bg-[GrayText]'
            )}
        />
    );
}

export { asksForMenu, Slider, type SliderEntryHandle };
