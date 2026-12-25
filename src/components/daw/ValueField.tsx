import {
    type ReactElement,
    type PointerEvent,
    type KeyboardEvent,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type ValueFieldProps = ClosedProps<{
    value: number;
    onChange: (val: number) => void;
    min?: number;
    max?: number;
    step?: number;
    fineStep?: number;
    unit?: string;
    label?: string;
    /**
     * Accessible name for the widget itself. Prefer it over labelling a wrapper:
     * `aria-label` on a role-less element has no ARIA mapping and is dropped, so
     * a wrapper label leaves the control anonymous to assistive tech.
     */
    ariaLabel?: string;
    /**
     * Id of the element carrying the reason this field is in the state it is in
     * — typically a lock reason the owner already renders visibly.
     *
     * Forwarded to the widget root, not to a wrapper, for the reason
     * `RotaryKnob`'s `title` is: the control and the explanation for its state
     * have to be the same node, or the explanation is visible only to sighted
     * mouse users. A badge rendered beside the field and referenced by nothing
     * is not announced, and `aria-readonly` is not announced on change either,
     * so without this a locked field silently stops responding.
     *
     * The owner supplies the live region; this only points at the text.
     */
    ariaDescribedBy?: string;
    onReset?: () => void;
    /**
     * When true the field is a readout only: dragging, keyboard adjustment and
     * double-click reset do nothing. Use it where the underlying value exists but
     * cannot be written from here, rather than leaving a control that quietly
     * writes elsewhere. Surfaced as `aria-readonly`, and the widget stays
     * focusable — a read-only control is still readable.
     */
    readOnly?: boolean;
    /**
     * `'live'` (default) reports every pointer move. `'release'` shows the
     * scrubbed value locally during the drag and reports it once, on release —
     * for values whose write is a transactional, undoable command, where one
     * history entry per pixel of drag is not a history.
     */
    commitMode?: 'live' | 'release';
    /**
     * With `commitMode="release"`, hears a drag before it is written: each new value on the way.
     * `onChange` still comes once, on release.
     */
    onPreview?: (val: number) => void;
    /**
     * A previewed drag has ended and nothing will be written: interrupted, taken off the page, or released
     * where it started. The owner puts back what it holds now, which may no longer be the drag's start.
     */
    onPreviewCancel?: () => void;
    /**
     * Names the saved state a `commitMode="release"` drag is worked from. When it changes under a drag, by
     * undo or another writer, the drag ends and writes nothing.
     */
    dragBasis?: string;
    /** `'panel'` stands as tall as `DawCompactSelect`'s panel size, for a field beside one. */
    size?: 'sm' | 'panel';
}>;

/** Each size's box, and the forced-colours edge it adds. */
const SIZE_CLASS_NAMES: Record<NonNullable<ValueFieldProps['size']>, { edge: string; box: string }> = {
    sm: { edge: '', box: 'py-0.5 text-[11px] leading-[15px]' },
    panel: { edge: FORCED_EDGE_CLASS_NAME, box: 'h-7 text-xs leading-[1.3]' },
};

/** The spinbutton's classes, by its size and by whether it is dragged or read only. */
function fieldClassName({
    size = 'sm',
    isDragging,
    readOnly,
}: {
    size: ValueFieldProps['size'];
    isDragging: boolean;
    readOnly: boolean;
}): string {
    const { edge, box } = SIZE_CLASS_NAMES[size];

    return cn(
        // `touch-none`: without it the browser claims a single-finger
        // drag as a scroll/pan gesture and answers our capture with
        // `pointercancel`, so the field cannot be scrubbed by touch at
        // all — measured as pointerdown → gotpointercapture →
        // pointercancel, zero `onChange`. `RotaryKnob` already carries
        // it. `select-none` only stops text selection; it does not
        // surrender the gesture.
        // The forced edge brings its own focus outline. A `focus-visible:outline-none` here would
        // outrank the edge and take both away.
        edge,
        'daw-recess flex items-center justify-center rounded-sm px-1.5 font-mono tabular-nums select-none touch-none outline-none focus-visible:ring-1 focus-visible:ring-ring',
        'transition-[color,box-shadow,border-color] duration-fast',
        'cursor-ns-resize',
        isDragging ? 'text-lit ring-1 ring-ring' : 'text-text-primary hover:text-lit',
        readOnly && 'cursor-default text-text-disabled hover:text-text-disabled',
        box
    );
}

/**
 * Snap to the nearest step, without the binary-float residue the bare
 * `Math.round(v / step) * step` leaves behind. At `step = 0.1` that arithmetic
 * turns 5.1 into 5.1000000000000005 — the readout rounds it away at two
 * decimals, so the noisy value is invisible right up until it is written into
 * the project.
 */
function snapToStep(value: number, stepSize: number): number {
    if (!(stepSize > 0)) {
        return value;
    }
    return Number((Math.round(value / stepSize) * stepSize).toPrecision(12));
}

/**
 * ValueField / ScrubField
 * Drag to scrub vertically/horizontally, double-click to reset,
 * Shift-drag for fine tuning. Arrow keys / Home / End adjust from the keyboard.
 */
export const ValueField = ({
    value,
    onChange,
    min = -100,
    max = 100,
    step = 1,
    fineStep = 0.1,
    unit = '',
    label,
    ariaLabel,
    ariaDescribedBy,
    onReset,
    readOnly = false,
    commitMode = 'live',
    onPreview,
    onPreviewCancel,
    dragBasis,
    size,
}: ValueFieldProps): ReactElement => {
    const [isDragging, setIsDragging] = useState(false);
    const [pendingValue, setPendingValue] = useState<number | null>(null);
    const draggingRef = useRef(false);
    /** The one pointer that owns the in-flight drag, and the only id ever released. */
    const activePointerIdRef = useRef<number | null>(null);
    const pendingValueRef = useRef<number | null>(null);
    const startYRef = useRef(0);
    const startValueRef = useRef(value);
    const startBasisRef = useRef(dragBasis);
    /** Whether the owner has heard a value that no write has followed. */
    const previewedRef = useRef(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const finalizeDragRef = useRef<() => void>(() => {});
    const cancelPreviewRef = useRef<() => void>(() => {});

    const cancelPreview = (): void => {
        if (!previewedRef.current) {
            return;
        }
        previewedRef.current = false;
        onPreviewCancel?.();
    };

    /**
     * The single exit for a drag that does not end in `pointerup`: `pointercancel`
     * (the OS steals the gesture), capture lost to something else, or a window /
     * tab switch. Mirrors `Fader.finalizeDrag` and `RotaryKnob.clearDragState`.
     *
     * This is not optional alongside the "already owned" guard in
     * `handlePointerDown`. Before that guard, an interrupted drag healed itself by
     * accident, because the next `pointerdown` re-seized `activePointerIdRef`
     * unconditionally. The guard removes that accidental recovery, so without a
     * finalizer a single `pointercancel` would strand the ref and leave the field
     * permanently deaf to the pointer. Guard and finalizer ship together.
     *
     * Unlike `handlePointerUp`, this runs outside any pointer event, so the stored
     * id can be genuinely stale — the pointer may have ended without this element
     * ever seeing its `pointerup`. Hence the `try`/`catch`: releasing an id that is
     * no longer an active pointer is the one case that really does throw.
     */
    const finalizeDrag = (): void => {
        if (!draggingRef.current) {
            return;
        }
        const pointerId = activePointerIdRef.current;
        draggingRef.current = false;
        activePointerIdRef.current = null;
        setIsDragging(false);
        // An interrupted gesture is an abort, not a commit. Dropping the pending
        // value matters most for `commitMode="release"`, where committing it would
        // write a value the user never released on — as an undoable command.
        pendingValueRef.current = null;
        setPendingValue(null);
        cancelPreview();
        if (pointerId === null || !rootRef.current) {
            return;
        }
        try {
            rootRef.current.releasePointerCapture(pointerId);
        } catch {
            // The browser may have already released capture before this runs.
        }
    };

    /**
     * `pointercancel` / `lostpointercapture` arrive for pointers this field does
     * not own: measured in Chromium, a second touch that `handlePointerDown`
     * ignored still gets implicit capture, and still fires `lostpointercapture`
     * here when it lifts. `finalizeDrag` takes no id, so routing those straight to
     * it would let an intruder abort the owner's drag — the very bug the ownership
     * guard exists to prevent, re-entering through the finalizer.
     */
    const handlePointerInterrupt = (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerId !== activePointerIdRef.current) {
            return;
        }
        finalizeDrag();
    };

    useLayoutEffect(() => {
        finalizeDragRef.current = finalizeDrag;
        cancelPreviewRef.current = cancelPreview;

        /**
         * A drag already in flight when `readOnly` flips true has to be dropped,
         * not merely stopped from starting. `handlePointerDown`, `handleKeyDown`
         * and `handleDoubleClick` guard the *entry* points, and the move / up
         * handlers work off refs, so without this a field that became read-only
         * mid-gesture kept scrubbing and still committed on release — measured
         * as `onChange(140)` from the lift with `aria-readonly="true"` already
         * on the element.
         *
         * `readOnly` is reachable mid-drag in ordinary use: the playhead
         * crossing into a tempo ramp during playback locks the tempo field under
         * the user's finger.
         *
         * Routing through `finalizeDrag` rather than guarding `handlePointerUp`
         * is the difference between aborting the gesture and silently dropping
         * its result. Guarding the lift alone would leave the readout tracking a
         * finger whose movement can no longer land anywhere, then swallow the
         * commit with no feedback. The finalizer hands the capture back and
         * clears the owner ref, and under `commitMode="release"` it also discards
         * the pending value so the readout reverts — the same treatment
         * `pointercancel`, lost capture, blur and tab-hide already get, and what
         * `RotaryKnob` does when `disabled` flips mid-drag.
         *
         * There is nothing to revert under `commitMode="live"`, the default:
         * `pendingValue` is never set, so the readout falls through to the `value`
         * prop either way. Every move up to the lock was already reported through
         * `onChange` while the field was still writable, and those writes stand —
         * so a controlled parent holds the last live value and the readout keeps
         * showing it (measured at 10 for a drag aborted there) rather than
         * snapping back to where the gesture began. Only the moves after the lock
         * are dropped. That is the intended outcome, not a gap in the abort.
         *
         * After the lock clears the pointer is usually still down, and the field
         * stays inert until a fresh press. Considered and left that way: a
         * cancelled gesture requiring a new press is the universal convention,
         * and every DAW does it. The case is not quite the one the convention was
         * formed around — the trigger here is an app-internal, transient
         * condition the app knows has cleared, not the OS taking the gesture away
         * — but resuming would mean re-seizing capture the browser no longer
         * grants us, re-deriving `startYRef` from a pointer position we are no
         * longer tracking, and deciding whether the resumed drag is anchored to
         * the old value or the new one. Not worth the machinery for a control
         * whose lock lasts as long as the playhead is inside a ramp.
         *
         * This is why `@eslint-react/set-state-in-effect` now warns on
         * `finalizeDrag`'s two setters (warn-only; CI runs `lint --quiet`). The
         * extra synchronous render is the point in release mode: a layout effect
         * commits the reverted readout before paint, so the locked field never
         * shows a frame of the pending value the aborted gesture had reached.
         * `RotaryKnob` escapes the rule only because it carries its drag state in
         * a DOM attribute rather than in `useState`.
         */
        if (readOnly && draggingRef.current) {
            finalizeDrag();
        }

        // A drag worked from state that has since been rewritten would overwrite the newer write on release.
        if (draggingRef.current && dragBasis !== startBasisRef.current) {
            finalizeDrag();
        }
    });

    // A field taken off the page mid-drag sees no further pointer event.
    useEffect(() => () => cancelPreviewRef.current(), []);

    // A drag interrupted by a window or tab switch never sees `pointerup`.
    useEffect(() => {
        const handleWindowBlur = (): void => {
            finalizeDragRef.current();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                finalizeDragRef.current();
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
        if (readOnly) {
            return;
        }
        /**
         * A drag already owns this field, so a second finger must not seize it.
         * Without this, the intruder overwrote `activePointerIdRef`, and then the
         * *intruder's* `pointerup` ended the drag and committed, while the real
         * owner's lift was discarded. `RotaryKnob` guards the same way.
         */
        if (activePointerIdRef.current !== null || event.button !== 0) {
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        activePointerIdRef.current = event.pointerId;
        draggingRef.current = true;
        setIsDragging(true);
        startYRef.current = event.clientY;
        startValueRef.current = value;
        startBasisRef.current = dragBasis;
    };

    const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
        if (!draggingRef.current) {
            return;
        }
        if (event.pointerId !== activePointerIdRef.current) {
            return;
        }

        const deltaY = startYRef.current - event.clientY;
        const currentStep = event.shiftKey ? fineStep : step;

        // Scalar sensitivity
        const sensitivity = event.shiftKey ? 0.05 : 0.5;
        let newValue = startValueRef.current + deltaY * sensitivity * currentStep;

        // Clamp
        if (min !== undefined) {
            newValue = Math.max(min, newValue);
        }
        if (max !== undefined) {
            newValue = Math.min(max, newValue);
        }

        // Snap to nearest step
        newValue = snapToStep(newValue, currentStep);

        if (commitMode === 'release') {
            // No vertical distance is the start value itself: snapping would round a saved fraction and write it.
            const draggedValue = deltaY === 0 ? startValueRef.current : newValue;
            if (draggedValue !== (pendingValueRef.current ?? startValueRef.current)) {
                previewedRef.current = true;
                onPreview?.(draggedValue);
            }
            pendingValueRef.current = draggedValue;
            setPendingValue(draggedValue);
            return;
        }
        onChange(newValue);
    };

    const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
        /**
         * A drag belongs to the pointer that started it. This used to end on *any*
         * `pointerup`: a second finger lifting, or a press that never became a drag
         * at all (read-only field, non-primary button — both early-return from
         * `handlePointerDown` without capturing), cleared the drag state and asked
         * the element to release a capture it had never taken for that id.
         *
         * Releasing the id we captured rather than `event.pointerId` is what
         * `Fader.finalizeDrag` and `RotaryKnob` already do.
         *
         * This is not about an exception. Measured in Chromium: releasing an id
         * that never captured does *not* throw — `releasePointerCapture` raises
         * `NotFoundError` only for an id that is no longer an active pointer, and a
         * pointer delivering `pointerup` is active by construction. That is also
         * why this handler needs no `try`/`catch`: it only ever releases the id of
         * the event being dispatched. The siblings wrap their release because
         * theirs runs from blur / visibilitychange / `pointercancel` finalizers,
         * outside any pointer event, where the stored id can genuinely be stale.
         */
        if (event.pointerId !== activePointerIdRef.current) {
            return;
        }
        draggingRef.current = false;
        activePointerIdRef.current = null;
        setIsDragging(false);
        event.currentTarget.releasePointerCapture(event.pointerId);

        const committed = pendingValueRef.current;
        pendingValueRef.current = null;
        setPendingValue(null);
        if (commitMode !== 'release' || committed === null) {
            return;
        }
        if (committed === startValueRef.current) {
            cancelPreview();
            return;
        }
        previewedRef.current = false;
        onChange(committed);
    };

    const handleDoubleClick = () => {
        if (readOnly) {
            return;
        }
        if (onReset) {
            onReset();
        }
    };

    /** Arrow / Home / End adjustment — a `spinbutton` that only responds to a drag is not one. */
    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        const isIncrement = event.key === 'ArrowUp' || event.key === 'ArrowRight';
        const isDecrement = event.key === 'ArrowDown' || event.key === 'ArrowLeft';
        const isHome = event.key === 'Home';
        const isEnd = event.key === 'End';
        if (!isIncrement && !isDecrement && !isHome && !isEnd) {
            return;
        }

        /**
         * Claim the key before deciding whether it does anything. A focused
         * `spinbutton` owns its arrows whether or not it can act on them right
         * now; a locked control that declines to act and *also* lets the key
         * through gives a keyboard user an unannounced page scroll where they
         * asked for a value change. Measured before this moved: `locked ArrowUp
         * -> writes: 0 defaultPrevented: false`. The pointer path already aborts
         * deliberately and hands the capture back rather than dropping the
         * gesture on the floor; this is the same courtesy for the keyboard.
         *
         * It also claims the key: `keyboardShortcutsContract.ts` skips a keydown
         * whose default a focused control already prevented, and a
         * `role="spinbutton"` div is not a text input, so this `preventDefault`
         * is what keeps an arrow here from reaching any global arrow shortcut.
         */
        event.preventDefault();
        if (readOnly || draggingRef.current) {
            return;
        }

        const currentStep = event.shiftKey ? fineStep : step;
        let nextValue: number;
        if (isHome) {
            nextValue = min;
        } else if (isEnd) {
            nextValue = max;
        } else {
            const direction = isIncrement ? 1 : -1;
            const stepped = value + direction * currentStep;
            nextValue = snapToStep(Math.max(min, Math.min(max, stepped)), currentStep);
        }

        if (nextValue === value) {
            return;
        }
        onChange(nextValue);
    };

    let displayValue = value;
    if (pendingValue !== null) {
        displayValue = pendingValue;
    }
    const roundedValue = Math.round(displayValue * 100) / 100;

    return (
        <div className="flex flex-col items-center gap-0.5 group">
            {label ? (
                <span className="mb-0.5 text-[11px] leading-[13.5px] font-semibold uppercase text-text-disabled">
                    {label}
                </span>
            ) : null}
            <div
                role="spinbutton"
                tabIndex={0}
                aria-label={ariaLabel ?? label}
                aria-describedby={ariaDescribedBy}
                aria-valuenow={roundedValue}
                aria-valuemin={min}
                aria-valuemax={max}
                aria-valuetext={`${roundedValue}${unit}`}
                aria-readonly={readOnly}
                ref={rootRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerInterrupt}
                onLostPointerCapture={handlePointerInterrupt}
                onDoubleClick={handleDoubleClick}
                onKeyDown={handleKeyDown}
                className={fieldClassName({ size, isDragging, readOnly })}
            >
                {roundedValue}
                {unit}
            </div>
        </div>
    );
};
