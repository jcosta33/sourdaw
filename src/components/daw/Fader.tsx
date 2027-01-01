import {
    type ReactElement,
    type PointerEvent,
    type KeyboardEvent,
    type Ref,
    useState,
    useRef,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
} from 'react';

import { type ClosedProps } from '#/components/closedProps';
import {
    dbToGain,
    faderPositionToValue,
    faderValueToPosition,
    formatDecibels,
    formatGainDb,
    type FaderValueScale,
} from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';
import { withMinusSign } from '#/utils/withMinusSign';

import { type DrivenValueHandle } from './drivenValueHandle';
import { type Tone, TONE_CLASS_NAMES } from './faderTones';

type FaderProps = ClosedProps<{
    value: number;
    /**
     * `isTransient` is `true` for the samples emitted while the cap is under the
     * pointer and `false` for the one value that settles the gesture — the same
     * contract `RotaryKnob` already exposes.
     *
     * A caller that ignores the flag sees the behaviour it had before: every
     * sample arrives, and the settled value arrives once more at the end. A
     * caller that reads it can drive the engine from the transient half and
     * commit project truth once, which is what turns a whole drag into one undo
     * entry instead of ninety.
     */
    onChange: (val: number, isTransient?: boolean) => void;
    min?: number;
    max?: number;
    step?: number;
    fineStep?: number;
    defaultValue?: number;
    bipolar?: boolean;
    /** Travel in px, or `'fill'` to stretch with a flex parent. */
    height?: number | 'fill';
    showScale?: boolean;
    /** Color tone for the active cap indicator */
    tone?: Tone;
    /**
     * audit M-083: accessible name for the slider itself. `aria-label` on the
     * surrounding markup does not name this control — the wrapper has no role,
     * so the label has no ARIA mapping and is dropped. Two call sites were
     * already passing this attribute into a props type that did not declare it;
     * TypeScript exempts hyphenated JSX attributes from excess-property checks,
     * so those labels vanished silently.
     */
    'aria-label'?: string;
    /** Id of the text that describes the control. */
    'aria-describedby'?: string;
    /**
     * audit M-083: unit for the announced value (e.g. `dB`). When set, the
     * slider reports `aria-valuetext` so assistive tech reads "-10 dB" rather
     * than a bare number. Omit it where the value is already unitless.
     */
    unit?: string;
    /** Opt into a continuous audio fader law; the default preserves generic linear travel. */
    valueScale?: FaderValueScale;
    /** Override the unity mark; audio scales default to 1 for gain and 0 for decibels. */
    unityValue?: number;
    /** Draws a line across the slot at the level shown through it, while the cap stays on `value`. */
    drivenValueRef?: Ref<DrivenValueHandle>;
}>;

/** dB marks for the fader scale */
const DB_MARKS = [6, 0, -6, -12, -24, -48] as const;

/** Keyboard coarse step (PageUp/PageDown) as a multiple of the normal step. */
const COARSE_STEP_MULTIPLIER = 10;

function isSliderKey(key: string): boolean {
    return (
        key === 'ArrowUp' ||
        key === 'ArrowDown' ||
        key === 'ArrowLeft' ||
        key === 'ArrowRight' ||
        key === 'PageUp' ||
        key === 'PageDown' ||
        key === 'Home' ||
        key === 'End'
    );
}

/**
 * Snap onto the step grid without the binary-float residue that bare
 * `Math.round(v / step) * step` leaves behind — at `step = 0.1` it turns 5.1
 * into 5.1000000000000005, which is invisible in the readout and permanent in
 * the project. Mirrors `ValueField`'s `snapToStep`.
 */
function snapToStep(value: number, stepSize: number): number {
    if (!(stepSize > 0)) {
        return value;
    }
    return Number((Math.round(value / stepSize) * stepSize).toPrecision(12));
}

/** The cap's travel in px, or `null` when there is none to divide by. A filled fader reads its track as it is now. */
function readTravelPx(height: number | 'fill', track: HTMLDivElement | null): number | null {
    const travel = height === 'fill' ? (track?.getBoundingClientRect().height ?? 0) : height;
    return travel > 0 ? travel : null;
}

function rootSizing(height: number | 'fill'): { className?: string; style?: { height: number } } {
    if (height === 'fill') {
        // 70px with the two 14px margins.
        return { className: 'min-h-[42px] flex-1 self-stretch' };
    }
    return { style: { height } };
}

/**
 * Fader
 * Vertical mixer fader with a copper cap, a recessed slot, marks at the dB positions and optional numbers.
 * Drag cap to slide, Shift for fine mode, double-click to reset.
 * Arrow keys step, Home/End jump to the bounds, PageUp/PageDown move coarsely.
 */
export const Fader = ({
    value,
    onChange,
    min = -70,
    max = 6,
    step = 0.5,
    fineStep = 0.1,
    defaultValue = 0,
    bipolar = false,
    height = 150,
    showScale = false,
    tone = 'cyan',
    unit,
    valueScale = 'linear',
    unityValue,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
    drivenValueRef,
}: FaderProps): ReactElement => {
    const [isDragging, setIsDragging] = useState(false);
    const draggingRef = useRef(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const trackRef = useRef<HTMLDivElement>(null);
    const drivenLineRef = useRef<HTMLDivElement>(null);
    const startYRef = useRef(0);
    const lastYRef = useRef(0);
    const startTravelRef = useRef<number | null>(null);
    const startValueRef = useRef(value);
    /** The latest value emitted during the gesture — the one the finalizer commits. */
    const currentValueRef = useRef(value);
    /**
     * Whether this gesture emitted at least one transient sample. A drag that
     * moves away and returns to its start pixel still moved the cap and drove
     * the engine with transient samples along the way — `currentValueRef` landing
     * back on the value the gesture began from does not mean nothing
     * happened, so the finalizer cannot use value equality to decide whether
     * to settle.
     */
    const hasEmittedTransientRef = useRef(false);
    /** audit M-082: the id of the captured pointer, so a finalizer that has no event can still release it. */
    const activePointerIdRef = useRef<number | null>(null);
    const finalizeDragRef = useRef<() => void>(() => {});
    const keyboardGestureActiveRef = useRef(false);
    const heldKeysRef = useRef<Set<string>>(new Set());
    const keyboardHasEmittedTransientRef = useRef(false);
    const finalizeKeyboardGestureRef = useRef<() => void>(() => {});

    const normalized = faderValueToPosition(value, min, max, valueScale);

    useImperativeHandle(
        drivenValueRef,
        (): DrivenValueHandle => ({
            show: (drivenValue) => {
                const line = drivenLineRef.current;
                if (!line) {
                    return;
                }
                line.hidden = drivenValue === null;
                if (drivenValue !== null) {
                    line.style.bottom = `${faderValueToPosition(drivenValue, min, max, valueScale) * 100}%`;
                }
            },
        }),
        [min, max, valueScale]
    );

    const clampAndSnap = (value1: number) => {
        let clamped = Number.isNaN(value1) ? min : Math.max(min, Math.min(max, value1));
        if (bipolar && Math.abs(clamped - defaultValue) < (max - min) * 0.05) {
            clamped = defaultValue;
        }
        return clamped;
    };

    /**
     * audit M-082: the single exit from a drag. Previously only `pointerup` on
     * the element cleared `draggingRef`, so a `pointercancel` (touch gesture
     * stolen by the OS) or an implicit capture release left the drag latched
     * forever — every later `pointermove` over the fader, plain hover with no
     * button held, kept writing the level. Every way a drag can end now routes
     * here. Matches `RotaryKnob`'s cancel / lost-capture / blur / visibility set.
     */
    const finalizeDrag = (): void => {
        if (!draggingRef.current) {
            return;
        }
        const pointerId = activePointerIdRef.current;
        draggingRef.current = false;
        activePointerIdRef.current = null;
        setIsDragging(false);
        // The commit that closes the gesture. It is emitted for every way a drag
        // can end — pointerup, cancel, lost capture, blur, tab switch — because a
        // caller that only persists on the commit would otherwise lose the whole
        // sweep when the OS steals the gesture. Emitted whenever the gesture sent
        // at least one transient sample, not when the final value differs from the
        // start: a drag that moves away and returns to its start pixel still drove
        // the engine through transients and must still settle project truth, even
        // though `currentValueRef` lands back on the value the gesture began from. A
        // bare click on the cap emits no transient and therefore stays a no-op.
        if (hasEmittedTransientRef.current) {
            onChange(currentValueRef.current, false);
        }
        if (pointerId === null || !rootRef.current) {
            return;
        }
        try {
            rootRef.current.releasePointerCapture(pointerId);
        } catch {
            // The browser may have already released capture before this finalizer runs.
        }
    };

    const finalizeKeyboardGesture = (): void => {
        if (!keyboardGestureActiveRef.current) {
            return;
        }
        keyboardGestureActiveRef.current = false;
        heldKeysRef.current.clear();
        const shouldCommit = keyboardHasEmittedTransientRef.current;
        keyboardHasEmittedTransientRef.current = false;
        if (shouldCommit) {
            onChange(currentValueRef.current, false);
        }
    };

    useLayoutEffect(() => {
        finalizeDragRef.current = finalizeDrag;
        finalizeKeyboardGestureRef.current = finalizeKeyboardGesture;
    });

    // Outside a gesture the control follows the prop; inside one the refs are
    // the gesture's own record and the prop may legitimately lag behind, since a
    // transient-aware caller is not writing it.
    useLayoutEffect(() => {
        if (!draggingRef.current && !keyboardGestureActiveRef.current) {
            currentValueRef.current = value;
        }
    });

    // audit M-082: a drag or held key interrupted by a window/tab switch never sees pointerup/keyup.
    useEffect(() => {
        const handleWindowBlur = (): void => {
            finalizeDragRef.current();
            finalizeKeyboardGestureRef.current();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                finalizeDragRef.current();
                finalizeKeyboardGestureRef.current();
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            // A panel switch (e.g. a keyboard shortcut) can unmount the fader
            // mid-gesture without ever firing blur, visibilitychange, pointerup,
            // or keyup. Finalizing here — before the listeners come off —
            // settles the gesture the same way those paths do; it is a no-op
            // when no gesture is open.
            finalizeDragRef.current();
            finalizeKeyboardGestureRef.current();
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || !trackRef.current) {
            return;
        }
        // A second pointer (touch or pen; a mouse cannot repeat a pointerdown
        // under capture) pressing while a drag is already open must not reset
        // this gesture: it would clear `hasEmittedTransientRef` and steal
        // `activePointerIdRef`, so the open pointer's later moves keep driving
        // the engine but its release finalizes with the flag cleared and never
        // settles. The already-captured pointer keeps the gesture exclusively.
        if (draggingRef.current) {
            return;
        }
        if (keyboardGestureActiveRef.current) {
            finalizeKeyboardGesture();
        }
        if (event.altKey) {
            onChange(defaultValue, false);
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        activePointerIdRef.current = event.pointerId;
        draggingRef.current = true;
        setIsDragging(true);
        hasEmittedTransientRef.current = false;

        const capEl = event.currentTarget.querySelector('[data-role="fader-cap"]');
        const isCapClick = capEl?.contains(event.target as Node);

        const rect = trackRef.current.getBoundingClientRect();
        if (!isCapClick && rect.height > 0) {
            const percent = 1 - (event.clientY - rect.top) / rect.height;
            const newValue = clampAndSnap(faderPositionToValue(percent, min, max, valueScale));
            onChange(newValue, true);
            hasEmittedTransientRef.current = true;
            currentValueRef.current = newValue;
            startValueRef.current = newValue;
            startYRef.current = event.clientY;
        } else {
            currentValueRef.current = value;
            startValueRef.current = value;
            startYRef.current = event.clientY;
        }
        lastYRef.current = event.clientY;
        startTravelRef.current = readTravelPx(height, trackRef.current);
    };

    const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
        // A second pointer (touch or pen) can move while the first pointer's
        // drag is still open — its capture belongs to the first pointer, but
        // React's synthetic pointer events still bubble from the element to
        // this handler regardless of which pointer moved. Without this check
        // a second finger sliding across the fader would steer the cap out
        // from under the pointer that actually owns the gesture.
        if (!draggingRef.current || event.pointerId !== activePointerIdRef.current) {
            return;
        }
        const travel = readTravelPx(height, trackRef.current);
        if (travel === null) {
            return;
        }
        // A resize mid-drag continues from here: the distance already dragged belongs to the old travel.
        if (travel !== startTravelRef.current) {
            startTravelRef.current = travel;
            startYRef.current = lastYRef.current;
            startValueRef.current = currentValueRef.current;
        }
        lastYRef.current = event.clientY;
        const deltaY = startYRef.current - event.clientY;
        const currentStep = event.shiftKey ? fineStep : step;
        const travelDelta = (deltaY / travel) * (event.shiftKey ? 0.1 : 1);
        let newValue: number;
        if (valueScale === 'linear') {
            newValue = startValueRef.current + travelDelta * (max - min);
        } else {
            const startPosition = faderValueToPosition(startValueRef.current, min, max, valueScale);
            newValue = faderPositionToValue(startPosition + travelDelta, min, max, valueScale);
        }
        newValue = Math.round(newValue / currentStep) * currentStep;
        const clamped = clampAndSnap(newValue);
        currentValueRef.current = clamped;
        hasEmittedTransientRef.current = true;
        onChange(clamped, true);
    };

    // A foreign pointer's release, cancel, or implicit-capture loss all bubble
    // here — bound to the same element, a second pointer's own pointerup,
    // pointercancel, or lostpointercapture fires just as readily as the
    // owning pointer's release, and must not close the owner's still-open
    // gesture. Measured in Chromium: a second touch that `handlePointerDown`
    // ignored still gets implicit capture, and still fires `lostpointercapture`
    // here when it lifts. Compare against the captured pointer before
    // finalizing. When no drag is open, `activePointerIdRef.current` is `null`
    // and every real `pointerId` fails the comparison, which is the same
    // no-op `finalizeDrag` already produces by guarding on
    // `draggingRef.current`. Only `onBlur` and the window
    // `blur`/`visibilitychange` listeners finalize unconditionally, because
    // those carry no `pointerId` at all.
    const handlePointerInterrupt = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.pointerId !== activePointerIdRef.current) {
            return;
        }
        finalizeDrag();
    };

    // `onBlur` carries no `pointerId`, so it finalizes unconditionally — same
    // as the window `blur`/`visibilitychange` listeners above.
    const handleForceFinalize = (): void => {
        finalizeDrag();
        finalizeKeyboardGesture();
    };

    /**
     * audit M-083: the APG slider keyboard contract — arrows step, Shift for the
     * fine step, Home/End to the bounds, PageUp/PageDown coarse. A held key
     * (initial press + OS auto-repeats, or multi-key switches while held) is one
     * gesture matching pointer drag: transient samples (`isTransient: true`)
     * stream while any slider key is held, and one settled commit
     * (`isTransient: false`) fires when all held slider keys release or the
     * gesture is interrupted (blur, visibility change, unmount, pointer/double-click,
     * or a command/non-slider key such as Undo/Tab/Escape).
     * https://www.w3.org/WAI/ARIA/apg/patterns/slider/
     */
    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (draggingRef.current) {
            return;
        }

        const sliderKey = isSliderKey(event.key);
        const hasCommandModifier = event.metaKey || event.ctrlKey || event.altKey;
        if (!sliderKey || hasCommandModifier) {
            if (keyboardGestureActiveRef.current && event.key !== 'Shift') {
                finalizeKeyboardGesture();
            }
            return;
        }

        if (!keyboardGestureActiveRef.current && event.repeat) {
            event.preventDefault();
            return;
        }

        if (keyboardGestureActiveRef.current && !event.repeat && heldKeysRef.current.has(event.key)) {
            finalizeKeyboardGesture();
        }

        event.preventDefault();

        const liveValue = currentValueRef.current;
        const isIncrement = event.key === 'ArrowUp' || event.key === 'ArrowRight';
        const isDecrement = event.key === 'ArrowDown' || event.key === 'ArrowLeft';
        const isCoarseIncrement = event.key === 'PageUp';
        const isCoarseDecrement = event.key === 'PageDown';
        const isHome = event.key === 'Home';
        const isEnd = event.key === 'End';

        let nextValue: number;
        if (isHome) {
            nextValue = clampAndSnap(min);
        } else if (isEnd) {
            nextValue = clampAndSnap(max);
        } else {
            let currentStep = step;
            if (event.shiftKey) {
                currentStep = fineStep;
            }
            if (isCoarseIncrement || isCoarseDecrement) {
                currentStep = step * COARSE_STEP_MULTIPLIER;
            }
            let direction = 1;
            if (isDecrement || isCoarseDecrement) {
                direction = -1;
            }
            nextValue = clampAndSnap(snapToStep(liveValue + direction * currentStep, currentStep));
        }

        keyboardGestureActiveRef.current = true;
        heldKeysRef.current.add(event.key);

        if (Object.is(nextValue, liveValue)) {
            return;
        }
        currentValueRef.current = nextValue;
        keyboardHasEmittedTransientRef.current = true;
        onChange(nextValue, true);
    };

    const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (!keyboardGestureActiveRef.current) {
            return;
        }
        if (!heldKeysRef.current.delete(event.key)) {
            return;
        }
        if (heldKeysRef.current.size === 0) {
            finalizeKeyboardGesture();
        }
    };

    const handleDoubleClick = () => {
        if (keyboardGestureActiveRef.current) {
            finalizeKeyboardGesture();
        }
        onChange(defaultValue, false);
    };

    const capBottomPct = normalized * 100;
    let unityTarget = unityValue ?? defaultValue;
    if (unityValue === undefined && valueScale === 'gain') {
        unityTarget = 1;
    } else if (unityValue === undefined && valueScale === 'decibels') {
        unityTarget = 0;
    }
    const unityPct = faderValueToPosition(unityTarget, min, max, valueScale) * 100;

    // audit M-083: the value the accessibility tree reports, kept inside the declared bounds.
    const reportedValue = Number.isNaN(value) ? min : Math.max(min, Math.min(max, value));
    let valueText: string | undefined;
    if (valueScale === 'gain') {
        valueText = `${withMinusSign(formatGainDb(reportedValue))} dB`;
    } else if (valueScale === 'decibels') {
        valueText = `${withMinusSign(formatDecibels(reportedValue))} dB`;
    } else if (unit) {
        valueText = `${withMinusSign(Math.round(reportedValue * 100) / 100)} ${unit}`;
    }

    const scalePosition = (db: number): number =>
        faderValueToPosition(valueScale === 'gain' ? dbToGain(db) : db, min, max, valueScale) * 100;
    const isScaleMarkVisible = (db: number): boolean => {
        const markValue = valueScale === 'gain' ? dbToGain(db) : db;
        return markValue >= min && markValue <= max;
    };
    // Unity draws its own longer marks.
    const slotMarks = DB_MARKS.filter(isScaleMarkVisible).filter((db) => scalePosition(db) !== unityPct);

    const sizing = rootSizing(height);

    return (
        <div
            ref={rootRef}
            // audit M-083: this was a bare div with pointer handlers only — no role,
            // no value, no name, no tab stop. A fader is a slider; the vertical
            // orientation has to be declared because the ARIA default is horizontal.
            // https://www.w3.org/WAI/ARIA/apg/patterns/slider/
            role="slider"
            tabIndex={0}
            aria-label={ariaLabel ?? 'Level'}
            aria-describedby={ariaDescribedBy}
            aria-orientation="vertical"
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={reportedValue}
            aria-valuetext={valueText}
            className={cn(
                'relative flex items-center select-none touch-none group',
                // `touch-none`: without it a single-finger vertical drag inside a
                // scrolling strip is a pan candidate, and the browser answers our
                // capture with `pointercancel` instead of letting the drag scrub.
                // The cap draws the focus ring: the root is only as wide as a caller makes it.
                'outline-none',
                // Half the cap's height, which is how far it stands past each end of the travel.
                'my-[14px]',
                sizing.className
            )}
            style={sizing.style}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerInterrupt}
            onPointerCancel={handlePointerInterrupt}
            onLostPointerCapture={handlePointerInterrupt}
            onBlur={handleForceFinalize}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onDoubleClick={handleDoubleClick}
        >
            {/* dB numbers, ending 2px left of the long marks however wide the root is. */}
            {showScale ? (
                <div className="pointer-events-none absolute right-[calc(50%+19px)] top-0 bottom-0 flex w-5 flex-col justify-between">
                    {DB_MARKS.filter(isScaleMarkVisible).map((db) => {
                        const pct = scalePosition(db);
                        return (
                            <span
                                key={db}
                                data-role={`fader-scale-tick-${db}`}
                                className={cn(
                                    'absolute right-0 font-mono text-[11px] leading-none',
                                    db === 0 ? 'text-text-primary' : 'text-text-disabled'
                                )}
                                style={{ bottom: `${pct}%`, transform: 'translateY(50%)' }}
                            >
                                {db > 0 ? `+${db}` : String(db)}
                            </span>
                        );
                    })}
                </div>
            ) : null}

            {/* The painted slot. It takes no pointer: the track and the cap box are the hit area. */}
            {/* The slot runs 4px past the travel at both ends. */}
            <div className="daw-fader-slot pointer-events-none absolute -top-1 -bottom-1 left-1/2 w-1 -translate-x-1/2 rounded-micro" />

            {/* Marks either side of the slot at the dB positions, the long pair at unity. */}
            <div
                data-role="fader-unity"
                className="daw-fader-mark pointer-events-none absolute left-1/2 -translate-x-1/2 translate-y-1/2"
                style={{ bottom: `${unityPct}%` }}
            />
            {slotMarks.map((db) => (
                <div
                    key={db}
                    data-role={`fader-scale-mark-${db}`}
                    className="daw-fader-tick pointer-events-none absolute left-1/2 -translate-x-1/2 translate-y-1/2"
                    style={{ bottom: `${scalePosition(db)}%` }}
                />
            ))}

            {/* The travel the pointer and the drag map onto */}
            <div
                ref={trackRef}
                data-role="fader-track"
                className="absolute top-0 bottom-0 left-1/2 w-[5px] -translate-x-1/2"
            />

            {/* Under the cap and wider than its face, so its ends still show where the two meet. */}
            {drivenValueRef ? (
                <div
                    ref={drivenLineRef}
                    data-role="fader-driven"
                    aria-hidden="true"
                    hidden
                    className="pointer-events-none absolute left-1/2 h-px w-8 -translate-x-1/2 translate-y-1/2 bg-fader-driven forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none"
                />
            ) : null}

            {/* Fader cap */}
            <div
                data-role="fader-cap"
                className={cn(
                    'absolute w-8 h-10 left-1/2 -ml-4 z-10',
                    'transition-all duration-instant',
                    isDragging ? 'cursor-grabbing' : 'cursor-grab',
                    'flex items-center justify-center'
                )}
                style={{ bottom: `calc(${capBottomPct}% - 20px)` }}
            >
                {/* The box above is the hit area; the cap is smaller, centred on the same value. */}
                <div
                    className={cn(
                        'daw-fader-cap relative h-7 w-[22px] rounded-micro group-focus-visible:outline-1 group-focus-visible:outline-offset-1 group-focus-visible:outline-ring',
                        // Forced colours drop the gradients, so the line is drawn again as a fill, inside the border.
                        'forced-colors:bg-[Canvas] forced-colors:after:absolute forced-colors:after:inset-x-0 forced-colors:after:top-[12.5px] forced-colors:after:h-px forced-colors:after:bg-[CanvasText]',
                        TONE_CLASS_NAMES[tone]
                    )}
                />
            </div>
        </div>
    );
};
