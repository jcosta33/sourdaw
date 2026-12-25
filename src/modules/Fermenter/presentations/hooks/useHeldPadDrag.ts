/**
 * The life of one drag on a pad: which pointer holds it, the pointer capture, Escape, and what the pad's live
 * region said at the press. A drag still live when the pad unmounts is cancelled.
 */
import { useEffect, useRef, useState } from 'react';

import { watchDragEscape } from './watchDragEscape';

type HeldPadDrag = {
    /** What the live region said at the press, while a drag is live, so that a drag is spoken once. */
    heldSpoken: string | null;
    isDragging: () => boolean;
    holds: (pointerId: number) => boolean;
    begin: (pad: HTMLElement, pointerId: number, spoken: string) => void;
    end: () => void;
    cancel: () => void;
};

export function useHeldPadDrag(onCancel: () => void): HeldPadDrag {
    const pointerRef = useRef<number | null>(null);
    const [heldSpoken, setHeldSpoken] = useState<string | null>(null);
    const stopEscapeWatchRef = useRef<(() => void) | null>(null);
    const cancelRef = useRef(onCancel);

    useEffect(() => {
        cancelRef.current = onCancel;
    }, [onCancel]);

    useEffect(
        () => () => {
            if (pointerRef.current !== null) {
                pointerRef.current = null;
                stopEscapeWatchRef.current?.();
                cancelRef.current();
            }
        },
        []
    );

    function release(): void {
        pointerRef.current = null;
        stopEscapeWatchRef.current?.();
        setHeldSpoken(null);
    }

    function cancel(): void {
        release();
        cancelRef.current();
    }

    function begin(pad: HTMLElement, pointerId: number, spoken: string): void {
        pointerRef.current = pointerId;
        pad.setPointerCapture(pointerId);
        stopEscapeWatchRef.current = watchDragEscape(() => {
            cancel();
            pad.releasePointerCapture(pointerId);
        });
        setHeldSpoken(spoken);
    }

    return {
        heldSpoken,
        isDragging: () => pointerRef.current !== null,
        holds: (pointerId) => pointerRef.current === pointerId,
        begin,
        end: release,
        cancel,
    };
}
