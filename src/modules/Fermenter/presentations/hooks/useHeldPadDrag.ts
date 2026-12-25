/**
 * The life of one drag on a pad: which pointer holds it, the pointer capture, Escape, and what the pad's live
 * region said at the press. A drag still live when the pad unmounts is cancelled. The window losing focus or the
 * page being hidden ends it as `onLeave` says.
 */
import { useEffect, useRef, useState } from 'react';

import { watchDragEscape } from './watchDragEscape';
import { watchPageLeave } from './watchPageLeave';

type HeldPadDrag = {
    /** What the live region said at the press, while a drag is live, so that a drag is spoken once. */
    heldSpoken: string | null;
    isDragging: () => boolean;
    holds: (pointerId: number) => boolean;
    begin: (pad: HTMLElement, pointerId: number, spoken: string) => void;
    end: () => void;
    cancel: () => void;
};

export function useHeldPadDrag(onCancel: () => void, onLeave: () => void): HeldPadDrag {
    const pointerRef = useRef<number | null>(null);
    const [heldSpoken, setHeldSpoken] = useState<string | null>(null);
    const stopWatchingRef = useRef<(() => void) | null>(null);
    const cancelRef = useRef(onCancel);
    const leaveRef = useRef(onLeave);

    useEffect(() => {
        cancelRef.current = onCancel;
        leaveRef.current = onLeave;
    }, [onCancel, onLeave]);

    useEffect(
        () => () => {
            if (pointerRef.current !== null) {
                pointerRef.current = null;
                stopWatchingRef.current?.();
                cancelRef.current();
            }
        },
        []
    );

    function release(): void {
        pointerRef.current = null;
        stopWatchingRef.current?.();
        setHeldSpoken(null);
    }

    function cancel(): void {
        release();
        cancelRef.current();
    }

    function begin(pad: HTMLElement, pointerId: number, spoken: string): void {
        pointerRef.current = pointerId;
        pad.setPointerCapture(pointerId);
        const stopEscapeWatch = watchDragEscape(() => {
            cancel();
            pad.releasePointerCapture(pointerId);
        });
        const stopLeaveWatch = watchPageLeave(() => {
            release();
            leaveRef.current();
            pad.releasePointerCapture(pointerId);
        });
        stopWatchingRef.current = () => {
            stopEscapeWatch();
            stopLeaveWatch();
        };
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
