import {
    type KeyboardEvent,
    type MouseEvent,
    type ReactElement,
    type PointerEvent,
    type Ref,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useRef,
} from 'react';

import { cn } from '#/utils/Styles/cn';
import { beginDragGesture } from '#/utils/UI/activeDragGesture';

import { type DrivenValueHandle } from './drivenValueHandle';
import { buildBipolarArc, buildUnipolarArc, knobFraction } from './knobArc';
import { KnobModulationHalos, type ModulationHalo } from './KnobModulationHalos';
import { KnobReachArc, type KnobReach } from './KnobReachArc';
import { KNOB_SIZES, type KnobSize } from './knobSizes';
import { type Tone, TONE_COLORS } from './knobTones';
import { type SliderKeyStepInput, useSliderKeyboardGesture } from './useSliderKeyboardGesture';

export type GestureAuthority = {
    /** Finalize the current owner synchronously before installing the new owner. */
    acquire: (finalize: () => void) => string | number;
    isCurrent: (token: string | number) => boolean;
};

export type RotaryKnobProps = {
    value: number;
    onChange: (val: number, isTransient?: boolean) => void;
    min?: number;
    max?: number;
    step?: number;
    fineStep?: number;
    defaultValue?: number;
    bipolar?: boolean;
    scale?: 'linear' | 'log';
    size?: KnobSize;
    className?: string;
    /** Label rendered below the knob. When set, the component expands its min-width to prevent label overlap. */
    label?: string;
    /** Explicit accessible name for contexts where the visible label is owned by surrounding markup. */
    'aria-label'?: string;
    /** The value in words, with its unit, for a screen reader to say in place of the number. */
    'aria-valuetext'?: string;
    /** Id of the text that describes the control, such as why it is disabled. */
    'aria-describedby'?: string;
    /**
     * Refuse manual value entry while still showing the current value.
     *
     * Expressed as `aria-disabled` rather than by dropping the element from the
     * tab order: a control is only disabled here when something about the
     * device's current mode makes it inert, and the user has to be able to
     * reach it to read the `title` that says so. Drag, keyboard and
     * double-click-to-default all refuse; nothing else about the control
     * changes, because the value it displays is still real and an automation
     * lane may still be writing it.
     */
    disabled?: boolean;
    /** Fade the dial alone, for a control with no effect right now. It can still be set unless also `disabled`. */
    dimmed?: boolean;
    /**
     * Hover/description text on the control itself.
     *
     * On the root rather than on an owning wrapper so that a disabled control
     * and the reason it is disabled are the same node: a caller cannot ship one
     * without the other, and a test that finds the control finds the reason.
     */
    title?: string;
    /** Optional presentation state for an owning view to decorate the control. */
    isLearning?: boolean;
    isMapped?: boolean;
    /** Optional context-menu behavior supplied by the owning view. */
    onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
    paramId?: string;
    /** Color tone for the value arc */
    tone?: Tone;
    /** Any CSS colour for the value arc; wins over `tone`. */
    arcColor?: string;
    /** Stable semantic owner token; changing it cancels an active drag without committing it. */
    gestureOwner?: string | number;
    /** Optional synchronous authority for controls that serialize competing gestures. */
    gestureAuthority?: GestureAuthority;
    /** Cancel an active drag when its pointer or view is lost. */
    onGestureCancel?: () => void;
    /**
     * R-C1: Active modulation sources displayed as colored conic-gradient halo arcs.
     * Each entry represents one modulator connected to this parameter.
     */
    modulations?: ModulationHalo[];
    /** The span something else can set this knob over, drawn as an arc outside the dial. */
    reach?: KnobReach;
    /** Moves the pointer and lights the value arc at the level shown through it via transform while marking `value`. */
    drivenValueRef?: Ref<DrivenValueHandle>;
};

export type RotaryKnobComponent = (props: RotaryKnobProps) => ReactElement;

/** How far inside the cap the pointer starts, clear of the copper rim. */
const POINTER_INSET = 2;

/** The root's cursor, and the fade of a disabled knob whose dial does not already carry it. */
function rootStateClassName({ disabled, dimmed }: { disabled: boolean; dimmed: boolean }): string {
    if (!disabled) {
        return 'cursor-ns-resize';
    }
    return cn('cursor-not-allowed', !dimmed && 'opacity-45');
}

const resolveArcColor = (arcColor: string | undefined, tone: Tone): string =>
    arcColor ?? `var(--part-color, ${TONE_COLORS[tone]})`;

/** Custom properties, so a render for a new `value` leaves the driven arc and pointer standing over it. */
const DRIVEN_ARC = '--knob-driven-arc';
const DRIVEN_POINTER_TRANSFORM = '--knob-driven-transform';

function buildValueArc(normalized: number, { bipolar, color }: { bipolar: boolean; color: string }): string {
    if (bipolar) {
        return buildBipolarArc(normalized, color);
    }
    return buildUnipolarArc(normalized, color);
}

/**
 * RotaryKnob
 * A domed metal cap with a copper rim, inside a ring that lights as the value arc.
 * Vertical drag sets value. Shift for fine control. Double-click resets.
 *
 * Performance: dragging state is tracked via refs, not React state,
 * so pointer-move never triggers re-renders on its own — only `onChange` does.
 */
export const RotaryKnob = ({
    value,
    onChange,
    min = 0,
    max = 100,
    step: stepProp,
    fineStep: fineStepProp,
    defaultValue = 50,
    bipolar = false,
    size = 'md',
    className,
    label,
    isLearning = false,
    isMapped = false,
    onContextMenu,
    paramId,
    tone = 'cyan',
    arcColor,
    modulations,
    reach,
    scale = 'linear',
    gestureOwner,
    gestureAuthority,
    onGestureCancel,
    'aria-label': ariaLabel,
    'aria-valuetext': ariaValueText,
    'aria-describedby': ariaDescribedBy,
    disabled = false,
    dimmed = false,
    title,
    drivenValueRef,
}: RotaryKnobProps): ReactElement => {
    // Derive sensible defaults from range when not explicitly provided
    const step = stepProp ?? Math.max(0.001, (max - min) / 200);
    const fineStep = fineStepProp ?? step / 10;
    const draggingRef = useRef(false);
    const endDragGestureRef = useRef<(() => void) | null>(null);
    const activePointerIdRef = useRef<number | null>(null);
    const startYRef = useRef(0);
    const startValueRef = useRef(value);
    const currentValueRef = useRef(value);
    const hasEmittedTransientRef = useRef(false);
    const hasKeyboardTakeoverRef = useRef(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const wellRef = useRef<HTMLDivElement>(null);
    const pointerRef = useRef<HTMLDivElement>(null);
    const baseMarkRef = useRef<HTMLDivElement>(null);
    const drivenValueStateRef = useRef<number | null>(null);
    const syncDrivenVisualRef = useRef<() => void>(() => {});
    const { px, ring: ringPx, pointer } = KNOB_SIZES[size];
    const onChangeRef = useRef(onChange);
    const onGestureCancelRef = useRef(onGestureCancel);
    const gestureOwnerAtStartRef = useRef<string | number | undefined>(gestureOwner);
    const gestureAuthorityRef = useRef<GestureAuthority | undefined>(gestureAuthority);
    const finalizeDragRef = useRef<(pointerId?: number) => boolean>(() => false);
    const cancelDragRef = useRef<() => void>(() => {});
    const settleGestureRef = useRef<() => void>(() => {});

    const releasePointerCapture = (pointerId: number | null): void => {
        if (pointerId === null || !rootRef.current) {
            return;
        }
        try {
            rootRef.current.releasePointerCapture(pointerId);
        } catch {
            // The browser may have already released capture before this finalizer runs.
        }
    };

    const clearDragState = (): void => {
        const pointerId = activePointerIdRef.current;
        draggingRef.current = false;
        hasEmittedTransientRef.current = false;
        hasKeyboardTakeoverRef.current = false;
        activePointerIdRef.current = null;
        gestureOwnerAtStartRef.current = undefined;
        endDragGestureRef.current?.();
        endDragGestureRef.current = null;
        rootRef.current?.removeAttribute('data-dragging');
        releasePointerCapture(pointerId);
        syncDrivenVisualRef.current();
    };

    const ownsGesture = (): boolean => {
        const token = gestureOwnerAtStartRef.current;
        const authority = gestureAuthorityRef.current;
        if (authority) {
            return token !== undefined && authority.isCurrent(token);
        }
        return Object.is(token, gestureOwner);
    };

    // The snap-home dead-zone must stay smaller than one keyboard step of the
    // active resolution. A fixed (max-min)*1% zone is wider than a step for
    // bipolar fine-stepped knobs (e.g. -1..1, step 0.01 → ±0.02 zone), so an
    // arrow keystroke computed the next value, the clamp snapped it straight
    // back to the default, and the Object.is guard swallowed the change —
    // keyboard alone could never leave the default. Half of the smaller of
    // (step, 1% of range) still catches a pointer release that lands near the
    // default, which is the gesture the snap exists for.
    const clamp = (value1: number, currentStep: number = step): number => {
        const snapZone = Math.min(currentStep, (max - min) * 0.01) / 2;
        let clamped = Math.max(min, Math.min(max, value1));
        if (bipolar && Math.abs(clamped - defaultValue) < snapZone) {
            clamped = defaultValue;
        }
        return clamped;
    };

    const quantize = (raw: number, currentStep: number): number => {
        const safeStep = Math.max(Number.EPSILON, currentStep);
        const stepFromMin = Math.round((raw - min) / safeStep);
        const quantized = min + stepFromMin * safeStep;
        return clamp(Number(quantized.toPrecision(15)), safeStep);
    };

    const computeKnobKeyValue = ({ key, shiftKey, liveValue }: SliderKeyStepInput): number => {
        if (key === 'Home') {
            return clamp(min);
        }
        if (key === 'End') {
            return clamp(max);
        }
        const currentStep = Math.max(Number.EPSILON, shiftKey ? fineStep : step);
        const direction = key === 'ArrowUp' || key === 'ArrowRight' ? 1 : -1;
        return quantize(liveValue + direction * currentStep, currentStep);
    };

    const keyboardGesture = useSliderKeyboardGesture({
        value,
        isDraggingRef: draggingRef,
        currentValueRef,
        includePageKeys: false,
        disabled,
        gestureOwner,
        gestureAuthority,
        onChange,
        onGestureCancel,
        computeNextValue: computeKnobKeyValue,
    });

    useLayoutEffect(() => {
        onChangeRef.current = onChange;
        onGestureCancelRef.current = onGestureCancel;
        gestureAuthorityRef.current = gestureAuthority;

        cancelDragRef.current = () => {
            if (!draggingRef.current) {
                return;
            }
            clearDragState();
            onGestureCancelRef.current?.();
        };
        settleGestureRef.current = () => {
            if (onGestureCancelRef.current) {
                cancelDragRef.current();
            } else {
                finalizeDragRef.current();
            }
        };

        // A drag that is already in flight when `disabled` flips true has to be
        // dropped, not merely stopped from starting. `handlePointerDown` and
        // `handleKeyDown` guard the *entry* points, and `handlePointerMove`
        // holds its own refs, so without this a knob that became inert
        // mid-gesture kept emitting transient writes and still committed on
        // pointer-up — measured at one transient and one commit. Dropping the
        // gesture here rather than finalizing it means the in-flight value is
        // discarded, which is the same treatment an owner change already gets
        // below.
        if (disabled && draggingRef.current) {
            cancelDragRef.current();
        }

        if (draggingRef.current && !gestureAuthority && !Object.is(gestureOwnerAtStartRef.current, gestureOwner)) {
            cancelDragRef.current();
        }

        finalizeDragRef.current = (pointerId?: number): boolean => {
            if (!draggingRef.current) {
                return false;
            }
            if (pointerId !== undefined && activePointerIdRef.current !== pointerId) {
                return false;
            }

            const ownsCurrentGesture = ownsGesture();
            const gestureValue = currentValueRef.current;
            const hadTransient = hasEmittedTransientRef.current;
            clearDragState();
            // Re-seed from the prop before committing. An owner that clamps the
            // requested value — linked macros hitting a group rail — stops moving
            // the prop while the gesture keeps climbing past it, and committing
            // the same clamped number produces no re-render, so the sync below
            // never runs. Left alone, the live value stays stranded above the
            // rail and every later arrow keystroke is spent walking back down to
            // it. A render that does follow the commit overwrites this again
            // with the value the owner actually accepted.
            currentValueRef.current = value;
            // The commit that closes the gesture. Emitted whenever the gesture
            // sent at least one transient sample, not when the final value differs
            // from the start: a drag that moves away and returns to its start
            // value still drove the engine through transients and must still settle
            // project truth, even though `currentValueRef` lands back on the value the
            // gesture began from. A bare click on the knob emits no transient and
            // remains silent.
            if (ownsCurrentGesture && hadTransient) {
                onChangeRef.current(gestureValue, false);
            } else {
                onGestureCancelRef.current?.();
            }
            return true;
        };
    });

    useEffect(() => {
        return () => {
            settleGestureRef.current();
        };
    }, []);

    useEffect(() => {
        const handleWindowBlur = (): void => {
            settleGestureRef.current();
            syncDrivenVisualRef.current();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                settleGestureRef.current();
                syncDrivenVisualRef.current();
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    // Every render, not only the ones where `value` changed: the divergence to
    // repair is a controlled owner refusing the requested value, which leaves the
    // prop identical while the live value has moved. Guarded on the drag flag
    // because a mid-gesture resync would fight the pointer — the owner clamps
    // each transient, and adopting the clamp would drag the gesture back to the
    // rail on every move.
    // The snap-home dead-zone must stay smaller than one keyboard step of the
    // active resolution. A fixed (max-min)*1% zone is wider than a step for
    // bipolar fine-stepped knobs (e.g. -1..1, step 0.01 → ±0.02 zone), so an
    // arrow keystroke computed the next value, the clamp snapped it straight
    // back to the default, and the Object.is guard swallowed the change —
    // keyboard alone could never leave the default. Half of the smaller of
    // (step, 1% of range) still catches a pointer release that lands near the
    // default, which is the gesture the snap exists for.
    const clamp = (value1: number, currentStep: number = step): number => {
        const snapZone = Math.min(currentStep, (max - min) * 0.01) / 2;
        let clamped = Math.max(min, Math.min(max, value1));
        if (bipolar && Math.abs(clamped - defaultValue) < snapZone) {
            clamped = defaultValue;
        }
        return clamped;
    };

    const quantize = (raw: number, currentStep: number): number => {
        const safeStep = Math.max(Number.EPSILON, currentStep);
        const stepFromMin = Math.round((raw - min) / safeStep);
        const quantized = min + stepFromMin * safeStep;
        return clamp(Number(quantized.toPrecision(15)), safeStep);
    };

    const computeKnobKeyValue = ({ key, shiftKey, liveValue }: SliderKeyStepInput): number => {
        if (key === 'Home') {
            return clamp(min);
        }
        if (key === 'End') {
            return clamp(max);
        }
        const currentStep = Math.max(Number.EPSILON, shiftKey ? fineStep : step);
        const direction = key === 'ArrowUp' || key === 'ArrowRight' ? 1 : -1;
        return quantize(liveValue + direction * currentStep, currentStep);
    };

    const keyboardGesture = useSliderKeyboardGesture({
        value,
        isDraggingRef: draggingRef,
        currentValueRef,
        includePageKeys: false,
        disabled,
        gestureOwner,
        gestureAuthority,
        onChange,
        onGestureCancel,
        computeNextValue: computeKnobKeyValue,
    });

    useLayoutEffect(() => {
        if (!draggingRef.current && !keyboardGesture.isActive()) {
            currentValueRef.current = value;
        }
    });

    const resetToDefault = (bypassEqualityCheck = false) => {
        if (disabled || (!bypassEqualityCheck && Object.is(value, defaultValue))) {
            return;
        }
        currentValueRef.current = defaultValue;
        onChange(defaultValue, false);
    };

    const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
        if (disabled || activePointerIdRef.current !== null || event.button !== 0) {
            return;
        }
        const didCommitKeyboard = keyboardGesture.finalize();
        if (event.altKey) {
            syncDrivenVisualRef.current();
            resetToDefault(didCommitKeyboard);
            return;
        }
        const gestureToken = gestureAuthorityRef.current?.acquire(() => finalizeDragRef.current()) ?? gestureOwner;
        event.currentTarget.setPointerCapture(event.pointerId);
        activePointerIdRef.current = event.pointerId;
        draggingRef.current = true;
        hasEmittedTransientRef.current = false;
        hasKeyboardTakeoverRef.current = didCommitKeyboard;
        gestureOwnerAtStartRef.current = gestureToken;
        let initialValue = value;
        if (didCommitKeyboard) {
            initialValue = currentValueRef.current;
        } else if (drivenValueStateRef.current !== null) {
            initialValue = drivenValueStateRef.current;
        }
        startYRef.current = event.clientY;
        startValueRef.current = initialValue;
        currentValueRef.current = initialValue;
        rootRef.current?.setAttribute('data-dragging', '');
        endDragGestureRef.current = beginDragGesture();
        if (didCommitKeyboard) {
            syncDrivenVisualRef.current();
        }
    };

    const normalized = knobFraction(value, { min, max, scale });

    const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
        if (!draggingRef.current || activePointerIdRef.current !== event.pointerId) {
            return;
        }
        if (!ownsGesture()) {
            cancelDragRef.current();
            return;
        }
        const deltaY = startYRef.current - event.clientY;
        const sweepPx = 150;

        let raw: number;
        if (scale === 'log' && min > 0) {
            const startNorm = (Math.log(startValueRef.current) - Math.log(min)) / (Math.log(max) - Math.log(min));
            let sensitivityNorm = 1 / sweepPx;
            if (event.shiftKey) {
                sensitivityNorm *= 0.1;
            }
            const newNorm = Math.max(0, Math.min(1, startNorm + deltaY * sensitivityNorm));
            raw = min * Math.exp(newNorm * (Math.log(max) - Math.log(min)));
        } else {
            let sensitivity = (max - min) / sweepPx;
            if (event.shiftKey) {
                sensitivity *= 0.1;
            }
            raw = startValueRef.current + deltaY * sensitivity;
        }

        const currentStep = event.shiftKey ? fineStep : step;
        const clamped = quantize(raw, currentStep);
        if (Object.is(clamped, currentValueRef.current)) {
            return;
        }
        currentValueRef.current = clamped;
        hasEmittedTransientRef.current = true;
        syncDrivenVisualRef.current();
        onChangeRef.current(clamped, true);
    };

    const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
        finalizeDragRef.current(event.pointerId);
    };

    const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
        if (onGestureCancelRef.current && activePointerIdRef.current === event.pointerId) {
            cancelDragRef.current();
        } else {
            handlePointerUp(event);
        }
    };

    const handleDoubleClick = () => {
        const didCommitKeyboard = keyboardGesture.finalize();
        syncDrivenVisual();
        resetToDefault(didCommitKeyboard);
    };

    const rotation = -135 + normalized * 270;

    // Conic arc gradient for the value ring
    const arcAngleDeg = normalized * 270;
    const arcColorValue = resolveArcColor(arcColor, tone);
    let arcBg = buildValueArc(normalized, { bipolar, color: arcColorValue });
    if (drivenValueRef) {
        arcBg = `var(${DRIVEN_ARC}, ${arcBg})`;
    }

    const syncDrivenVisual = (): void => {
        const isUserControlling =
            (draggingRef.current && (hasEmittedTransientRef.current || hasKeyboardTakeoverRef.current)) ||
            keyboardGesture.isActive();
        const drivenValue = drivenValueStateRef.current;
        if (drivenValue === null || isUserControlling) {
            wellRef.current?.style.removeProperty(DRIVEN_ARC);
            pointerRef.current?.style.removeProperty(DRIVEN_POINTER_TRANSFORM);
            if (baseMarkRef.current) {
                baseMarkRef.current.hidden = true;
            }
            return;
        }
        const fraction = knobFraction(drivenValue, { min, max, scale });
        const drivenRotation = -135 + fraction * 270;
        wellRef.current?.style.setProperty(DRIVEN_ARC, buildValueArc(fraction, { bipolar, color: arcColorValue }));
        pointerRef.current?.style.setProperty(DRIVEN_POINTER_TRANSFORM, `rotate(${drivenRotation}deg)`);
        if (baseMarkRef.current) {
            baseMarkRef.current.hidden = false;
        }
    };

    // The snap-home dead-zone must stay smaller than one keyboard step of the
    // active resolution. A fixed (max-min)*1% zone is wider than a step for
    // bipolar fine-stepped knobs (e.g. -1..1, step 0.01 → ±0.02 zone), so an
    // arrow keystroke computed the next value, the clamp snapped it straight
    // back to the default, and the Object.is guard swallowed the change —
    // keyboard alone could never leave the default. Half of the smaller of
    // (step, 1% of range) still catches a pointer release that lands near the
    // default, which is the gesture the snap exists for.
    const clamp = (value1: number, currentStep: number = step): number => {
        const snapZone = Math.min(currentStep, (max - min) * 0.01) / 2;
        let clamped = Math.max(min, Math.min(max, value1));
        if (bipolar && Math.abs(clamped - defaultValue) < snapZone) {
            clamped = defaultValue;
        }
        return clamped;
    };

    const quantize = (raw: number, currentStep: number): number => {
        const safeStep = Math.max(Number.EPSILON, currentStep);
        const stepFromMin = Math.round((raw - min) / safeStep);
        const quantized = min + stepFromMin * safeStep;
        return clamp(Number(quantized.toPrecision(15)), safeStep);
    };

    const computeKnobKeyValue = ({ key, shiftKey, liveValue }: SliderKeyStepInput): number => {
        if (key === 'Home') {
            return clamp(min);
        }
        if (key === 'End') {
            return clamp(max);
        }
        const currentStep = Math.max(Number.EPSILON, shiftKey ? fineStep : step);
        const direction = key === 'ArrowUp' || key === 'ArrowRight' ? 1 : -1;
        return quantize(liveValue + direction * currentStep, currentStep);
    };

    const keyboardGesture = useSliderKeyboardGesture({
        value,
        isDraggingRef: draggingRef,
        currentValueRef,
        includePageKeys: false,
        disabled,
        gestureOwner,
        gestureAuthority,
        onChange,
        onGestureCancel,
        computeNextValue: computeKnobKeyValue,
    });

    useLayoutEffect(() => {
        syncDrivenVisualRef.current = syncDrivenVisual;
        syncDrivenVisual();
    });

    useImperativeHandle(
        drivenValueRef,
        (): DrivenValueHandle => ({
            show: (drivenValue) => {
                drivenValueStateRef.current = drivenValue;
                syncDrivenVisualRef.current();
            },
        }),
        []
    );

    const accessibleName = ariaLabel ?? label ?? paramId ?? 'Parameter control';
    const ariaValue = Math.max(min, Math.min(max, value));
    const handleFocusLoss = (): void => {
        settleGestureRef.current();
        keyboardGesture.finalize();
        syncDrivenVisual();
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        keyboardGesture.handleKeyDown(event);
        syncDrivenVisual();
    };

    const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>): void => {
        keyboardGesture.handleKeyUp(event);
        syncDrivenVisual();
    };

    return (
        <div
            ref={rootRef}
            role="slider"
            tabIndex={0}
            aria-label={accessibleName}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={ariaValue}
            aria-valuetext={ariaValueText}
            aria-describedby={ariaDescribedBy}
            aria-disabled={disabled || undefined}
            title={title}
            className={cn(
                'relative flex flex-col items-center select-none touch-none outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-border-focus',
                rootStateClassName({ disabled, dimmed }),
                label && 'min-w-fit',
                className
            )}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onLostPointerCapture={handlePointerCancel}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onBlur={handleFocusLoss}
            onDoubleClick={handleDoubleClick}
            onContextMenu={onContextMenu}
        >
            {isLearning ? (
                <div className="absolute inset-[-4px] rounded-full border border-dashed border-[var(--color-accent-lavender)] animate-pulse pointer-events-none z-10" />
            ) : null}
            {isMapped && !isLearning ? (
                <div className="absolute top-0 right-0 size-2 rounded-full bg-[var(--color-accent-lavender)]/80 pointer-events-none z-10" />
            ) : null}
            {/* The well: its own background is the value arc */}
            <div
                ref={wellRef}
                data-knob-well=""
                // A dimmed knob fades here and not on the root, disabled or not: its focus ring, label and MIDI
                // marks keep their strength.
                className={cn('relative rounded-full', dimmed && 'opacity-45')}
                style={{ width: px, height: px, background: arcBg }}
            >
                <KnobModulationHalos modulations={modulations} arcAngleDeg={arcAngleDeg} />
                <KnobReachArc reach={reach} min={min} max={max} scale={scale} />

                <div className="daw-knob-cap pointer-events-none absolute rounded-full" style={{ inset: ringPx }} />
                {drivenValueRef ? (
                    <div
                        ref={baseMarkRef}
                        data-role="knob-base-mark"
                        aria-hidden="true"
                        hidden
                        className="pointer-events-none absolute rounded-full"
                        style={{ inset: ringPx + POINTER_INSET, transform: `rotate(${rotation}deg)` }}
                    >
                        <div
                            className="absolute top-0 left-1/2 -translate-x-1/2 bg-fader-driven opacity-70 forced-colors:bg-[CanvasText]"
                            style={{
                                width: pointer.width,
                                height: pointer.length,
                            }}
                        />
                    </div>
                ) : null}
                {/* Only the pointer turns. No CSS transition on transform, for instant response. */}
                <div
                    ref={pointerRef}
                    data-role="knob-pointer"
                    className="pointer-events-none absolute rounded-full"
                    style={{
                        inset: ringPx + POINTER_INSET,
                        transform: drivenValueRef
                            ? `var(${DRIVEN_POINTER_TRANSFORM}, rotate(${rotation}deg))`
                            : `rotate(${rotation}deg)`,
                    }}
                >
                    <div
                        className="absolute top-0 left-1/2 -translate-x-1/2 bg-cap-pointer forced-colors:bg-[CanvasText]"
                        style={{
                            width: pointer.width,
                            height: pointer.length,
                        }}
                    />
                </div>
            </div>
            {label ? (
                // The 9px line keeps the knob the height it was with a smaller label and a 2px gap.
                <span className="whitespace-nowrap text-[11px] leading-[9px] text-text-tertiary">{label}</span>
            ) : null}
        </div>
    );
};
