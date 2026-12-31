import {
    type PointerEvent,
    type KeyboardEvent,
    type RefObject,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

type ValueScrubOptions = {
    /** The element that takes pointer capture for a drag. */
    rootRef: RefObject<HTMLDivElement | null>;
    value: number;
    min: number;
    max: number;
    step: number;
    fineStep: number;
    readOnly: boolean;
    /**
     * `'live'` reports every pointer move. `'release'` holds the scrubbed value locally during the drag and
     * reports it once, on release.
     */
    commitMode: 'live' | 'release';
    onChange: (value: number) => void;
    onPreview?: (value: number) => void;
    onPreviewCancel?: () => void;
    dragBasis?: string;
};

type DragAbortOptions = {
    finalizeDrag: () => void;
    cancelPreview: () => void;
    draggingRef: RefObject<boolean>;
    startBasisRef: RefObject<string | undefined>;
    readOnly: boolean;
    dragBasis: string | undefined;
};

/**
 * Snap to the nearest step, without the binary-float residue the bare
 * `Math.round(v / step) * step` leaves behind: at `step = 0.1` it turns 5.1 into
 * 5.1000000000000005, which a rounded readout hides until it is saved.
 */
function snapToStep(value: number, stepSize: number): number {
    if (!(stepSize > 0)) {
        return value;
    }
    return Number((Math.round(value / stepSize) * stepSize).toPrecision(12));
}

/**
 * Whether a key is held into an app shortcut, which a value control neither acts on nor claims. Shift is not
 * one of them: it makes a step fine.
 */
export function isAppShortcut({
    metaKey,
    ctrlKey,
    altKey,
}: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey'>): boolean {
    return metaKey || ctrlKey || altKey;
}

/** Where an Arrow, Home or End key takes the value, or `null` for any other key. */
function keyedValue({
    key,
    value,
    min,
    max,
    stepSize,
}: {
    key: string;
    value: number;
    min: number;
    max: number;
    stepSize: number;
}): number | null {
    if (key === 'Home') {
        return min;
    }
    if (key === 'End') {
        return max;
    }

    let direction: number;
    if (key === 'ArrowUp' || key === 'ArrowRight') {
        direction = 1;
    } else if (key === 'ArrowDown' || key === 'ArrowLeft') {
        direction = -1;
    } else {
        return null;
    }
    const stepped = value + direction * stepSize;
    return snapToStep(Math.max(min, Math.min(max, stepped)), stepSize);
}

/** The state of the drag in flight and its single way out when it does not end in `pointerup`. */
function useDragSession({
    rootRef,
    value,
    dragBasis,
    onPreviewCancel,
}: Pick<ValueScrubOptions, 'rootRef' | 'value' | 'dragBasis' | 'onPreviewCancel'>) {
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

    const cancelPreview = (): void => {
        if (!previewedRef.current) {
            return;
        }
        previewedRef.current = false;
        onPreviewCancel?.();
    };

    /**
     * For `pointercancel`, lost capture, and a window or tab switch. Without it the "already owned"
     * guard on `pointerdown` would leave the control deaf to the pointer after one interrupted drag.
     * The stored id can be stale here, outside any pointer event, so releasing it can throw.
     */
    const finalizeDrag = (): void => {
        if (!draggingRef.current) {
            return;
        }
        const pointerId = activePointerIdRef.current;
        draggingRef.current = false;
        activePointerIdRef.current = null;
        setIsDragging(false);
        // An interrupted gesture is an abort: committing would write a value the user never released on.
        pendingValueRef.current = null;
        setPendingValue(null);
        cancelPreview();
        if (pointerId === null || !rootRef.current) {
            return;
        }
        try {
            rootRef.current.releasePointerCapture(pointerId);
        } catch (error) {
            // The browser may have already released capture before this runs.
            void error;
        }
    };

    return {
        isDragging,
        setIsDragging,
        pendingValue,
        setPendingValue,
        draggingRef,
        activePointerIdRef,
        pendingValueRef,
        startYRef,
        startValueRef,
        startBasisRef,
        previewedRef,
        cancelPreview,
        finalizeDrag,
    };
}

/** Ends a drag that no pointer event on the control will end. */
function useDragAbort({
    finalizeDrag,
    cancelPreview,
    draggingRef,
    startBasisRef,
    readOnly,
    dragBasis,
}: DragAbortOptions): void {
    const finalizeDragRef = useRef<() => void>(() => {});
    const cancelPreviewRef = useRef<() => void>(() => {});

    useLayoutEffect(() => {
        finalizeDragRef.current = finalizeDrag;
        cancelPreviewRef.current = cancelPreview;

        /**
         * Turning read-only under a drag aborts it, so it neither keeps scrubbing nor commits. Guarding
         * only the release would leave the readout tracking a finger that can write nothing. Under
         * `'live'` the writes made before the lock stand. A layout effect reverts the readout before
         * paint, and a new drag needs a fresh press.
         */
        if (readOnly && draggingRef.current) {
            finalizeDrag();
        }

        // A drag worked from state that has since been rewritten would overwrite the newer write on release.
        if (draggingRef.current && dragBasis !== startBasisRef.current) {
            finalizeDrag();
        }
    });

    // A control taken off the page mid-drag sees no further pointer event.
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
}

function dragPointerHandlers(session: ReturnType<typeof useDragSession>, options: ValueScrubOptions) {
    const { value, min, max, step, fineStep, readOnly, commitMode, onChange, onPreview, dragBasis } = options;
    const { draggingRef, activePointerIdRef, pendingValueRef, startValueRef, previewedRef } = session;

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        if (readOnly) {
            return;
        }
        // A second finger must not seize a drag that already has an owner: its lift would commit.
        if (activePointerIdRef.current !== null || event.button !== 0) {
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        activePointerIdRef.current = event.pointerId;
        draggingRef.current = true;
        session.setIsDragging(true);
        session.startYRef.current = event.clientY;
        startValueRef.current = value;
        session.startBasisRef.current = dragBasis;
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        if (!draggingRef.current) {
            return;
        }
        if (event.pointerId !== activePointerIdRef.current) {
            return;
        }

        const deltaY = session.startYRef.current - event.clientY;
        const currentStep = event.shiftKey ? fineStep : step;

        // Scalar sensitivity
        const sensitivity = event.shiftKey ? 0.05 : 0.5;
        const scrubbed = startValueRef.current + deltaY * sensitivity * currentStep;
        const newValue = snapToStep(Math.min(max, Math.max(min, scrubbed)), currentStep);

        if (commitMode === 'release') {
            // No vertical distance is the start value itself: snapping would round a saved fraction and write it.
            const draggedValue = deltaY === 0 ? startValueRef.current : newValue;
            if (draggedValue !== (pendingValueRef.current ?? startValueRef.current)) {
                previewedRef.current = true;
                onPreview?.(draggedValue);
            }
            pendingValueRef.current = draggedValue;
            session.setPendingValue(draggedValue);
            return;
        }
        onChange(newValue);
    };

    const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
        /**
         * Only the owning pointer ends the drag. No `try` here: the id released is the one of the event
         * being dispatched, which is still an active pointer.
         */
        if (event.pointerId !== activePointerIdRef.current) {
            return;
        }
        draggingRef.current = false;
        activePointerIdRef.current = null;
        session.setIsDragging(false);
        event.currentTarget.releasePointerCapture(event.pointerId);

        const committed = pendingValueRef.current;
        pendingValueRef.current = null;
        session.setPendingValue(null);
        if (commitMode !== 'release' || committed === null) {
            return;
        }
        if (committed === startValueRef.current) {
            session.cancelPreview();
            return;
        }
        previewedRef.current = false;
        onChange(committed);
    };

    return { onPointerDown, onPointerMove, onPointerUp };
}

/**
 * The gesture of a vertically scrubbed value: pointer drag with its interruptions, and the Arrow, Home
 * and End keys. Shift makes both fine.
 */
export function useValueScrub(options: ValueScrubOptions) {
    const { value, min, max, step, fineStep, readOnly, onChange, dragBasis } = options;
    const session = useDragSession(options);
    useDragAbort({
        finalizeDrag: session.finalizeDrag,
        cancelPreview: session.cancelPreview,
        draggingRef: session.draggingRef,
        startBasisRef: session.startBasisRef,
        readOnly,
        dragBasis,
    });
    const pointer = dragPointerHandlers(session, options);

    /**
     * `pointercancel` and `lostpointercapture` also arrive for pointers that do not own the drag: a second
     * touch still gets implicit capture. Those must not abort the owner's drag.
     */
    const onPointerInterrupt = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.pointerId !== session.activePointerIdRef.current) {
            return;
        }
        session.finalizeDrag();
    };

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (isAppShortcut(event)) {
            return;
        }
        const stepSize = event.shiftKey ? fineStep : step;
        const nextValue = keyedValue({ key: event.key, value, min, max, stepSize });
        if (nextValue === null) {
            return;
        }

        /**
         * Claim the key even when nothing happens, or a locked control lets it scroll the page. A
         * `spinbutton` is not a text input, so this is also what keeps global arrow shortcuts off it.
         */
        event.preventDefault();
        if (readOnly || session.draggingRef.current) {
            return;
        }
        if (nextValue === value) {
            return;
        }
        onChange(nextValue);
    };

    return {
        isDragging: session.isDragging,
        pendingValue: session.pendingValue,
        onPointerDown: pointer.onPointerDown,
        onPointerMove: pointer.onPointerMove,
        onPointerUp: pointer.onPointerUp,
        onPointerInterrupt,
        onKeyDown,
    };
}
