import { useEffect, useRef } from 'react';

export const LONG_PRESS_MS = 500;
/** Further than this from where it landed, a held finger or pen is a drag. */
export const LONG_PRESS_TOLERANCE_PX = 8;

export type LongPressPoint = { clientX: number; clientY: number };

type LongPressPointerEvent = LongPressPoint & { pointerType: string; pointerId: number };

type LongPressPhase = 'idle' | 'waiting' | 'fired';

/**
 * Long press for touch and pen. Start it on every pointer down; a mouse only resets it. The phase
 * outlives the release, so the mouse events a browser emulates afterwards can be told apart.
 */
export const useLongPress = () => {
    const phaseRef = useRef<LongPressPhase>('idle');
    const stopRef = useRef<(() => void) | null>(null);
    const heldPointerRef = useRef<number | null>(null);

    useEffect(() => () => stopRef.current?.(), []);

    const start = (event: LongPressPointerEvent, onLongPress: (point: LongPressPoint) => void): void => {
        // A second finger or pen does not take over a press that is still waiting.
        if (stopRef.current && heldPointerRef.current !== event.pointerId) {
            return;
        }
        stopRef.current?.();
        phaseRef.current = 'idle';
        if (event.pointerType !== 'touch' && event.pointerType !== 'pen') {
            return;
        }
        const { clientX, clientY, pointerId } = event;

        const stop = (): void => {
            window.clearTimeout(timer);
            window.removeEventListener('pointermove', handleMove);
            window.removeEventListener('pointerup', handleEnd);
            window.removeEventListener('pointercancel', handleEnd);
            window.removeEventListener('blur', cancel);
            stopRef.current = null;
        };
        const cancel = (): void => {
            stop();
            phaseRef.current = 'idle';
        };
        const handleMove = (moveEvent: PointerEvent): void => {
            const distance = Math.hypot(moveEvent.clientX - clientX, moveEvent.clientY - clientY);
            if (moveEvent.pointerId === pointerId && distance > LONG_PRESS_TOLERANCE_PX) {
                cancel();
            }
        };
        const handleEnd = (endEvent: PointerEvent): void => {
            if (endEvent.pointerId === pointerId) {
                cancel();
            }
        };

        const timer = window.setTimeout(() => {
            stop();
            phaseRef.current = 'fired';
            onLongPress({ clientX, clientY });
        }, LONG_PRESS_MS);
        phaseRef.current = 'waiting';
        stopRef.current = stop;
        heldPointerRef.current = pointerId;
        window.addEventListener('pointermove', handleMove);
        window.addEventListener('pointerup', handleEnd);
        window.addEventListener('pointercancel', handleEnd);
        window.addEventListener('blur', cancel);
    };

    return {
        start,
        isWaiting: (): boolean => phaseRef.current === 'waiting',
        hasFired: (): boolean => phaseRef.current === 'fired',
        /**
         * For a mouse down: true for the one a browser emulates after a long press, which is kept
         * from everything else, so that it takes no focus and closes no menu as an outside press.
         */
        swallowEmulatedPress: (event: { preventDefault: () => void; stopPropagation: () => void }): boolean => {
            if (phaseRef.current !== 'fired') {
                return false;
            }
            event.preventDefault();
            event.stopPropagation();
            return true;
        },
        /** The platform opened its own context menu for this press before the timer did. */
        settle: (): void => {
            if (phaseRef.current !== 'waiting') {
                return;
            }
            stopRef.current?.();
            phaseRef.current = 'fired';
        },
    };
};
