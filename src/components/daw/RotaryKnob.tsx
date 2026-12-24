import {
    type KeyboardEvent,
    type MouseEvent,
    type ReactElement,
    type PointerEvent,
    useEffect,
    useLayoutEffect,
    useRef,
} from 'react';

import { cn } from '#/utils/Styles/cn';

type Tone =
    | 'neutral'
    | 'amber'
    | 'cyan'
    | 'peach'
    | 'lavender'
    | 'mint'
    | 'steel'
    | 'danger'
    | 'rose'
    | 'indigo'
    | 'sage'
    | 'copper'
    | 'gluten'
    | 'fermenter'
    | 'toaster';

const TONE_COLORS: Record<Tone, string> = {
    neutral: 'var(--color-text-tertiary)',
    amber: 'var(--color-accent-amber)',
    cyan: 'var(--color-accent-cyan)',
    peach: 'var(--color-accent-peach)',
    lavender: 'var(--color-accent-lavender)',
    mint: 'var(--color-accent-mint)',
    steel: 'var(--color-accent-steel)',
    danger: 'var(--color-state-danger)',
    rose: 'var(--color-accent-rose)',
    indigo: 'var(--color-accent-indigo)',
    sage: 'var(--color-accent-sage)',
    copper: 'var(--color-accent-copper)',
    gluten: 'var(--color-device-gluten)',
    fermenter: 'var(--color-device-fermenter)',
    toaster: 'var(--color-device-toaster)',
};

/** The unlit part of the 270 degree sweep. */
const UNLIT_ARC = 'var(--color-knob-track)';

type ModulationHalo = {
    id: string;
    /** Fraction of full sweep (-1 to +1) representing modulation depth */
    amount: number;
    /** CSS color string for this modulation source */
    color: string;
    /** Current source output, used for emphasis without hiding its mapped range at zero. */
    activity?: number;
    preview?: boolean;
};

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
    size?: 'sm' | 'md' | 'lg' | 'xl' | 'panel-xs' | 'panel-sm' | 'panel' | 'panel-lg';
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
    /** Fade the dial of a control that has no effect right now but can still be set. `disabled` wins over it. */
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
};

export type RotaryKnobComponent = (props: RotaryKnobProps) => ReactElement;

const FINE_POINTER = { width: 1.5, length: '34%' } as const;
/** Each size's width, the ring its cap leaves uncovered for the value arc, and its pointer. */
const SIZES = {
    sm: { px: 24, ring: 2, pointer: FINE_POINTER },
    md: { px: 32, ring: 3, pointer: FINE_POINTER },
    lg: { px: 40, ring: 3, pointer: FINE_POINTER },
    xl: { px: 72, ring: 3, pointer: { width: 3, length: '25%' } },
    'panel-xs': { px: 36, ring: 3, pointer: FINE_POINTER },
    'panel-sm': { px: 38, ring: 3, pointer: FINE_POINTER },
    panel: { px: 56, ring: 4, pointer: FINE_POINTER },
    'panel-lg': { px: 78, ring: 5, pointer: FINE_POINTER },
} as const;
/** How far inside the cap the pointer starts, clear of the copper rim. */
const POINTER_INSET = 2;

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
    modulations,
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
}: RotaryKnobProps): ReactElement => {
    // Derive sensible defaults from range when not explicitly provided
    const step = stepProp ?? Math.max(0.001, (max - min) / 200);
    const fineStep = fineStepProp ?? step / 10;
    const draggingRef = useRef(false);
    const activePointerIdRef = useRef<number | null>(null);
    const startYRef = useRef(0);
    const startValueRef = useRef(value);
    const currentValueRef = useRef(value);
    const hasEmittedTransientRef = useRef(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const { px, ring: ringPx, pointer } = SIZES[size];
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
        activePointerIdRef.current = null;
        gestureOwnerAtStartRef.current = undefined;
        rootRef.current?.removeAttribute('data-dragging');
        releasePointerCapture(pointerId);
    };

    const ownsGesture = (): boolean => {
        const token = gestureOwnerAtStartRef.current;
        const authority = gestureAuthorityRef.current;
        if (authority) {
            return token !== undefined && authority.isCurrent(token);
        }
        return Object.is(token, gestureOwner);
    };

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
            if (ownsCurrentGesture && hasEmittedTransientRef.current) {
                onChangeRef.current(gestureValue, false);
            } else {
                onGestureCancelRef.current?.();
            }
            return true;
        };
    });

    // Every render, not only the ones where `value` changed: the divergence to
    // repair is a controlled owner refusing the requested value, which leaves the
    // prop identical while the live value has moved. Guarded on the drag flag
    // because a mid-gesture resync would fight the pointer — the owner clamps
    // each transient, and adopting the clamp would drag the gesture back to the
    // rail on every move.
    useLayoutEffect(() => {
        if (!draggingRef.current) {
            currentValueRef.current = value;
        }
    });

    useEffect(() => {
        return () => {
            settleGestureRef.current();
        };
    }, []);

    useEffect(() => {
        const handleWindowBlur = (): void => {
            settleGestureRef.current();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                settleGestureRef.current();
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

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

    const resetToDefault = () => {
        if (disabled || Object.is(value, defaultValue)) {
            return;
        }
        onChange(defaultValue, false);
    };

    const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
        if (disabled || activePointerIdRef.current !== null || event.button !== 0) {
            return;
        }
        if (event.altKey) {
            resetToDefault();
            return;
        }
        const gestureToken = gestureAuthorityRef.current?.acquire(() => finalizeDragRef.current()) ?? gestureOwner;
        event.currentTarget.setPointerCapture(event.pointerId);
        activePointerIdRef.current = event.pointerId;
        draggingRef.current = true;
        hasEmittedTransientRef.current = false;
        gestureOwnerAtStartRef.current = gestureToken;
        startYRef.current = event.clientY;
        startValueRef.current = value;
        currentValueRef.current = value;
        rootRef.current?.setAttribute('data-dragging', '');
    };

    const normalized =
        scale === 'log' && min > 0
            ? Math.max(0, Math.min(1, (Math.log(value) - Math.log(min)) / (Math.log(max) - Math.log(min))))
            : Math.max(0, Math.min(1, (value - min) / (max - min)));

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
        onChangeRef.current(clamped, true);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (disabled || draggingRef.current) {
            return;
        }

        const isIncrement = event.key === 'ArrowUp' || event.key === 'ArrowRight';
        const isDecrement = event.key === 'ArrowDown' || event.key === 'ArrowLeft';
        const isHome = event.key === 'Home';
        const isEnd = event.key === 'End';
        if (!isIncrement && !isDecrement && !isHome && !isEnd) {
            return;
        }

        event.preventDefault();
        const currentStep = Math.max(Number.EPSILON, event.shiftKey ? fineStep : step);
        const liveValue = currentValueRef.current;
        let nextValue: number;
        if (isHome) {
            nextValue = clamp(min);
        } else if (isEnd) {
            nextValue = clamp(max);
        } else {
            const direction = isIncrement ? 1 : -1;
            nextValue = quantize(liveValue + direction * currentStep, currentStep);
        }
        if (Object.is(nextValue, liveValue)) {
            return;
        }

        const authority = gestureAuthorityRef.current;
        if (authority) {
            const token = authority.acquire(() => finalizeDragRef.current());
            if (!authority.isCurrent(token)) {
                return;
            }
        }
        currentValueRef.current = nextValue;
        onChangeRef.current(nextValue, false);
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
        resetToDefault();
    };

    const rotation = -135 + normalized * 270;

    // Conic arc gradient for the value ring
    const arcAngleDeg = normalized * 270;
    const arcColor = TONE_COLORS[tone];
    const arcBg = bipolar
        ? buildBipolarArc(normalized, arcColor)
        : `conic-gradient(from 225deg, ${arcColor} 0deg, ${arcColor} ${arcAngleDeg}deg, ${UNLIT_ARC} ${arcAngleDeg}deg, ${UNLIT_ARC} 270deg, transparent 270deg)`;
    const accessibleName = ariaLabel ?? label ?? paramId ?? 'Parameter control';
    const ariaValue = Math.max(min, Math.min(max, value));
    const handleFocusLoss = (): void => {
        settleGestureRef.current();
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
                disabled ? 'cursor-not-allowed opacity-45' : 'cursor-ns-resize',
                label && 'min-w-fit',
                className
            )}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onLostPointerCapture={handlePointerCancel}
            onKeyDown={handleKeyDown}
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
                // A dimmed knob fades here and not on the root: it is still usable, so its focus ring, label and
                // MIDI marks keep their strength.
                className={cn('relative rounded-full', dimmed && !disabled && 'opacity-45')}
                style={{ width: px, height: px, background: arcBg }}
            >
                {/* R-C1: Modulation halo arcs — one layer per connected modulator */}
                {modulations?.map((mod, index) => {
                    const sweepDeg = Math.min(270, Math.abs(mod.amount * 270));
                    const rangeStart = mod.amount >= 0 ? arcAngleDeg : arcAngleDeg - sweepDeg;
                    const rangeEnd = mod.amount >= 0 ? arcAngleDeg + sweepDeg : arcAngleDeg;
                    const lo = Math.max(0, Math.min(270, rangeStart));
                    const hi = Math.max(0, Math.min(270, rangeEnd));
                    const haloBg = `conic-gradient(from 225deg, transparent 0deg, transparent ${lo}deg, ${mod.color} ${lo}deg, ${mod.color} ${hi}deg, transparent ${hi}deg)`;
                    return (
                        <div
                            key={mod.id}
                            data-modulation-halo={mod.id}
                            data-preview={mod.preview || undefined}
                            className="absolute rounded-full pointer-events-none"
                            style={{
                                inset: -(index + 1) * 5,
                                background: haloBg,
                                mask: 'radial-gradient(circle, transparent 63%, black 66%, black 70%, transparent 73%)',
                                WebkitMask:
                                    'radial-gradient(circle, transparent 63%, black 66%, black 70%, transparent 73%)',
                                opacity: mod.preview ? 0.65 : 0.65 + 0.3 * Math.abs(mod.activity ?? 0),
                            }}
                        />
                    );
                })}

                <div className="daw-knob-cap pointer-events-none absolute rounded-full" style={{ inset: ringPx }} />
                {/* Only the pointer turns. No CSS transition on transform, for instant response. */}
                <div
                    className="pointer-events-none absolute rounded-full"
                    style={{ inset: ringPx + POINTER_INSET, transform: `rotate(${rotation}deg)` }}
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

/** Build a bipolar conic arc that fills outward from center (50% = 135deg from start) */
function buildBipolarArc(normalized: number, color: string): string {
    const centerDeg = 135; // 50% of 270° sweep
    const valueDeg = normalized * 270;
    // Lit between the center and the value, whichever side of the center the value is on.
    const litFrom = Math.min(centerDeg, valueDeg);
    const litTo = Math.max(centerDeg, valueDeg);
    return `conic-gradient(from 225deg, ${UNLIT_ARC} 0deg, ${UNLIT_ARC} ${litFrom}deg, ${color} ${litFrom}deg, ${color} ${litTo}deg, ${UNLIT_ARC} ${litTo}deg, ${UNLIT_ARC} 270deg, transparent 270deg)`;
}
