/**
 * The life of one drag on a pad: which pointer holds it, the pointer capture and Escape. A drag still live when
 * the pad unmounts is cancelled. The window losing focus or the page being hidden ends it as `onLeave` says.
 */
import { useEffect, useRef } from 'react';

import { watchDragEscape } from '#/utils/UI/watchDragEscape';

import { watchPageLeave } from './watchPageLeave';

type HeldPadDrag = {
    isDragging: () => boolean;
    holds: (pointerId: number) => boolean;
    begin: (pad: HTMLElement, pointerId: number) => void;
    end: () => void;
    cancel: () => void;
};

export function useHeldPadDrag(onCancel: () => void, onLeave: () => void): HeldPadDrag {
    const pointerRef = useRef<number | null>(null);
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
    }

    function cancel(): void {
        release();
        cancelRef.current();
    }

    function begin(pad: HTMLElement, pointerId: number): void {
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
    }

    return {
        isDragging: () => pointerRef.current !== null,
        holds: (pointerId) => pointerRef.current === pointerId,
        begin,
        end: release,
        cancel,
    };
}
