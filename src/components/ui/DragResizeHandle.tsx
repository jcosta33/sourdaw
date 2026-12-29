import {
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type ReactElement,
    type Ref,
    useEffect,
    useRef,
} from 'react';

import { cn } from '#/utils/Styles/cn';

export type DragResizeHandleProps = {
    ref?: Ref<HTMLDivElement>;
    side?: 'left' | 'right' | 'top' | 'bottom';
    direction?: 'horizontal' | 'vertical';
    onResize: (delta: number) => void;
    onResizeEnd?: () => void;
    /** Overrides onResizeEnd when the initiating pointer is canceled. */
    onResizeCancel?: () => void;
    /** Watches an active captured resize and returns cleanup. Calling finish settles the current size. */
    onCapturedResizeStart?: (finish: () => void) => () => void;
    className?: string;
    cursor?: string;
    'aria-label': string;
    'aria-valuenow'?: number;
    'aria-valuemin'?: number;
    'aria-valuemax'?: number;
    /**
     * Sets the size outright. Home and End use it when given: a delta from `aria-valuenow` is wrong for a
     * panel whose shown size differs from its stored one.
     */
    onSetSize?: (size: number) => void;
    step?: number;
    tabIndex?: number;
    onMouseDown?: (event: MouseEvent<HTMLDivElement>) => void;
    onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
};

type KeyboardDeltaOptions = {
    key: string;
    vertical: boolean;
    effectiveSide: 'left' | 'right' | 'top' | 'bottom';
    step: number;
    ariaValueNow?: number;
    ariaValueMin?: number;
    ariaValueMax?: number;
};

const isVertical = (direction?: 'horizontal' | 'vertical', side?: 'left' | 'right' | 'top' | 'bottom'): boolean => {
    if (direction !== undefined) {
        return direction === 'vertical';
    }
    if (side === undefined) {
        return true;
    }
    return side === 'left' || side === 'right';
};

const homeEndBound = (key: string, min: number | undefined, max: number | undefined): number | undefined => {
    if (key === 'Home') {
        return min;
    }
    return key === 'End' ? max : undefined;
};

const computeKeyboardDelta = ({
    key,
    vertical,
    effectiveSide,
    step,
    ariaValueNow,
    ariaValueMin,
    ariaValueMax,
}: KeyboardDeltaOptions): number | null => {
    let delta: number | null = null;

    if (vertical) {
        if (key === 'ArrowRight') {
            delta = step;
        } else if (key === 'ArrowLeft') {
            delta = -step;
        }
    } else if (key === 'ArrowDown') {
        delta = step;
    } else if (key === 'ArrowUp') {
        delta = -step;
    }

    if (delta !== null) {
        return effectiveSide === 'left' || effectiveSide === 'top' ? -delta : delta;
    }

    if (key === 'Home' && ariaValueMin !== undefined && ariaValueNow !== undefined) {
        return ariaValueMin - ariaValueNow;
    }

    if (key === 'End' && ariaValueMax !== undefined && ariaValueNow !== undefined) {
        return ariaValueMax - ariaValueNow;
    }

    return null;
};

type CapturedPointer = { element: HTMLElement; pointerId: number };

const releaseCapturedPointer = (captured: CapturedPointer | null): void => {
    if (!captured) {
        return;
    }
    const { element, pointerId } = captured;
    try {
        if (typeof element.hasPointerCapture === 'function') {
            if (element.hasPointerCapture(pointerId)) {
                element.releasePointerCapture(pointerId);
            }
        } else if (typeof element.releasePointerCapture === 'function') {
            element.releasePointerCapture(pointerId);
        }
    } catch {
        // ignore
    }
};

type DragEvent = globalThis.MouseEvent | globalThis.PointerEvent;
type DragOwner = number | 'mouse' | null;

const ownsDragEvent = (owner: DragOwner, event: DragEvent): boolean =>
    owner === ('pointerId' in event ? event.pointerId : 'mouse');

const attachDocumentListeners = (onMove: (event: DragEvent) => void, onEnd: (event: DragEvent) => void): void => {
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onEnd);
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onEnd);
    document.addEventListener('pointercancel', onEnd);
};

const detachDocumentListeners = (onMove: (event: DragEvent) => void, onEnd: (event: DragEvent) => void): void => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onEnd);
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onEnd);
    document.removeEventListener('pointercancel', onEnd);
};

const capturePointer = (targetElement?: HTMLElement, pointerId?: number): CapturedPointer | null => {
    if (targetElement && pointerId !== undefined && typeof targetElement.setPointerCapture === 'function') {
        try {
            targetElement.setPointerCapture(pointerId);
            return { element: targetElement, pointerId };
        } catch {
            return null;
        }
    }
    return null;
};

const setBodyDragStyles = (cursor: string): void => {
    document.body.style.cursor = cursor;
    document.body.style.userSelect = 'none';
};

const clearBodyDragStyles = (): void => {
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
};

type ResizePointerCapture = {
    pointer: CapturedPointer | null;
    stopWatching: (() => void) | null;
};

const releaseResizePointerCapture = (capture: ResizePointerCapture): void => {
    const { pointer, stopWatching } = capture;
    capture.pointer = null;
    capture.stopWatching = null;
    stopWatching?.();
    releaseCapturedPointer(pointer);
};

const watchResizePointerCapture = (
    capture: ResizePointerCapture,
    onCapturedResizeStart: DragResizeHandleProps['onCapturedResizeStart'],
    finishResize: () => void
): void => {
    const { pointer } = capture;
    if (!onCapturedResizeStart || !pointer) {
        return;
    }
    const { element, pointerId } = pointer;
    if (!element.hasPointerCapture?.(pointerId)) {
        return;
    }

    const finish = (): void => {
        if (capture.pointer === pointer) {
            finishResize();
        }
    };
    const onLostCapture = (event: globalThis.PointerEvent): void => {
        if (event.target === element && event.pointerId === pointerId) {
            finish();
        }
    };
    const stopWatching = onCapturedResizeStart(finish);
    if (capture.pointer !== pointer) {
        stopWatching();
        return;
    }
    element.addEventListener('lostpointercapture', onLostCapture);
    capture.stopWatching = () => {
        element.removeEventListener('lostpointercapture', onLostCapture);
        stopWatching();
    };
};

type UseDragResizeOptions = {
    vertical: boolean;
    effectiveSide: 'left' | 'right' | 'top' | 'bottom';
    cursor?: string;
    onResize: (delta: number) => void;
    onResizeEnd?: () => void;
    onResizeCancel?: () => void;
    onCapturedResizeStart?: DragResizeHandleProps['onCapturedResizeStart'];
    onMouseDown?: (event: MouseEvent<HTMLDivElement>) => void;
    onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
};

const useDragResize = ({
    vertical,
    effectiveSide,
    cursor,
    onResize,
    onResizeEnd,
    onResizeCancel,
    onCapturedResizeStart,
    onMouseDown,
    onPointerDown,
}: UseDragResizeOptions) => {
    const dragOwnerRef = useRef<DragOwner>(null);
    const isDragging = (): boolean => dragOwnerRef.current !== null;
    const startRef = useRef(0);
    const onResizeRef = useRef(onResize);
    const onResizeEndRef = useRef(onResizeEnd);
    const onResizeCancelRef = useRef(onResizeCancel ?? onResizeEnd);
    const verticalRef = useRef(vertical);
    const sideRef = useRef(effectiveSide);
    const cursorRef = useRef(cursor);
    const pointerCaptureRef = useRef<ResizePointerCapture>({ pointer: null, stopWatching: null });

    useEffect(() => {
        onResizeRef.current = onResize;
        onResizeEndRef.current = onResizeEnd;
        onResizeCancelRef.current = onResizeCancel ?? onResizeEnd;
        verticalRef.current = vertical;
        sideRef.current = effectiveSide;
        cursorRef.current = cursor;
    }, [onResize, onResizeEnd, onResizeCancel, vertical, effectiveSide, cursor]);

    const handleDocumentMoveRef = useRef<(event: DragEvent) => void>(() => {});
    handleDocumentMoveRef.current = (event) => {
        if (!ownsDragEvent(dragOwnerRef.current, event)) {
            return;
        }
        const current = verticalRef.current ? event.clientX : event.clientY;
        const diff = current - startRef.current;
        if (diff === 0) {
            return;
        }
        startRef.current = current;
        const delta = sideRef.current === 'left' || sideRef.current === 'top' ? -diff : diff;
        onResizeRef.current(delta);
    };

    const moveListenerRef = useRef((event: DragEvent) => {
        handleDocumentMoveRef.current(event);
    });

    const endListenerRef = useRef((event: DragEvent) => {
        handleDocumentEndRef.current(event);
    });

    const cleanupDrag = () => {
        if (dragOwnerRef.current === null) {
            return;
        }
        dragOwnerRef.current = null;
        detachDocumentListeners(moveListenerRef.current, endListenerRef.current);
        clearBodyDragStyles();
        releaseResizePointerCapture(pointerCaptureRef.current);
    };

    const handleDocumentEndRef = useRef<(event: DragEvent) => void>(() => {});
    handleDocumentEndRef.current = (event) => {
        if (!ownsDragEvent(dragOwnerRef.current, event)) {
            return;
        }
        cleanupDrag();
        const callback = event.type === 'pointercancel' ? onResizeCancelRef.current : onResizeEndRef.current;
        callback?.();
    };

    useEffect(() => cleanupDrag, []);

    const startDrag = (clientX: number, clientY: number, targetElement?: HTMLElement, pointerId?: number): void => {
        dragOwnerRef.current = pointerId ?? 'mouse';
        startRef.current = verticalRef.current ? clientX : clientY;
        setBodyDragStyles(cursorRef.current ?? (verticalRef.current ? 'col-resize' : 'row-resize'));

        pointerCaptureRef.current.pointer = capturePointer(targetElement, pointerId);
        attachDocumentListeners(moveListenerRef.current, endListenerRef.current);
    };

    const handleMouseDown = (event: MouseEvent<HTMLDivElement>): void => {
        onMouseDown?.(event);
        if (event.button !== 0 || isDragging()) {
            return;
        }
        event.preventDefault();
        startDrag(event.clientX, event.clientY);
    };

    const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        onPointerDown?.(event);
        if (event.button !== 0 || isDragging()) {
            return;
        }
        event.preventDefault();
        startDrag(event.clientX, event.clientY, event.currentTarget, event.pointerId);
        if (event.isPrimary) {
            watchResizePointerCapture(pointerCaptureRef.current, onCapturedResizeStart, () => {
                cleanupDrag();
                onResizeEndRef.current?.();
            });
        }
    };

    return { handleMouseDown, handlePointerDown, isDragging };
};

/**
 * A thin bar that can be dragged or navigated via keyboard to resize a neighboring panel.
 * Supports mouse, pointer events with pointer capture, keyboard navigation, and ARIA attributes.
 */
export const DragResizeHandle = ({
    ref,
    side,
    direction,
    onResize,
    onResizeEnd,
    onResizeCancel,
    onCapturedResizeStart,
    className,
    cursor,
    'aria-label': ariaLabel,
    'aria-valuenow': ariaValueNow,
    'aria-valuemin': ariaValueMin,
    'aria-valuemax': ariaValueMax,
    onSetSize,
    step = 10,
    tabIndex = 0,
    onMouseDown,
    onPointerDown,
}: DragResizeHandleProps): ReactElement => {
    const vertical = isVertical(direction, side);
    const effectiveSide = side ?? (vertical ? 'right' : 'bottom');

    const { handleMouseDown, handlePointerDown, isDragging } = useDragResize({
        vertical,
        effectiveSide,
        cursor,
        onResize,
        onResizeEnd,
        onResizeCancel,
        onCapturedResizeStart,
        onMouseDown,
        onPointerDown,
    });

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (isDragging()) {
            return;
        }
        const bound = homeEndBound(event.key, ariaValueMin, ariaValueMax);
        if (onSetSize !== undefined && bound !== undefined) {
            event.preventDefault();
            onSetSize(bound);
            onResizeEnd?.();
            return;
        }
        const delta = computeKeyboardDelta({
            key: event.key,
            vertical,
            effectiveSide,
            step,
            ariaValueNow,
            ariaValueMin,
            ariaValueMax,
        });

        if (delta !== null) {
            event.preventDefault();
            onResize(delta);
            onResizeEnd?.();
        }
    };

    return (
        <div
            ref={ref}
            className={cn(
                'shrink-0 select-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                // Forced colours drop the ring's shadow, so an outline stands for it, inside the bar for a handle
                // on a frame that clips.
                'forced-colors:focus-visible:outline-solid forced-colors:focus-visible:outline-2 forced-colors:focus-visible:-outline-offset-2 forced-colors:focus-visible:outline-[CanvasText]',
                'bg-surface-tray hover:bg-surface-raised active:bg-surface-overlay',
                vertical
                    ? [
                          'w-[5px] cursor-col-resize border-x border-border-hairline',
                          // groove center line
                          'relative after:absolute after:inset-y-2 after:left-1/2 after:-translate-x-1/2 after:w-px after:bg-border-soft',
                      ]
                    : [
                          'h-[5px] cursor-row-resize border-y border-border-hairline',
                          // groove center line
                          'relative after:absolute after:inset-x-4 after:top-1/2 after:-translate-y-1/2 after:h-px after:bg-border-soft',
                      ],
                className
            )}
            style={cursor ? { cursor } : undefined}
            role="separator"
            aria-orientation={vertical ? 'vertical' : 'horizontal'}
            aria-label={ariaLabel}
            aria-valuenow={ariaValueNow}
            aria-valuemin={ariaValueMin}
            aria-valuemax={ariaValueMax}
            tabIndex={tabIndex ?? 0}
            onKeyDown={handleKeyDown}
            onMouseDown={handleMouseDown}
            onPointerDown={handlePointerDown}
        />
    );
};
