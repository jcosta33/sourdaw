import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

import { capCentreAt, volumeAtCentre } from './faderTravel';

type FaderGrab = {
    volume: number;
    onVolume: (volume: number) => void;
};

type ActiveDrag = {
    pointerId: number;
    release: () => void;
};

export type StartFaderDrag = (event: ReactPointerEvent<HTMLElement>, grab: FaderGrab) => void;

/**
 * One drag at a time for a set of faders, owned by the pointer that started it. That pointer pressing
 * again, the window losing focus or the set leaving the screen ends it.
 */
export function useFaderDrag(): StartFaderDrag {
    const activeDragRef = useRef<ActiveDrag | null>(null);

    useEffect(
        () => () => {
            activeDragRef.current?.release();
        },
        []
    );

    return (event, { volume, onVolume }) => {
        const { pointerId } = event;
        const heldByAnother = activeDragRef.current !== null && activeDragRef.current.pointerId !== pointerId;
        if (event.button !== 0 || heldByAnother) {
            return;
        }
        activeDragRef.current?.release();

        const fader = event.currentTarget;
        // The cap is the fader's only child, so a press on anything but the fader itself took hold of the cap.
        const tookCap = event.target !== fader;
        const offset = tookCap ? event.clientY - capCentreAt(fader.getBoundingClientRect(), volume) : 0;
        const follow = (clientY: number) => {
            // Measured on every move, so a panel resize or scroll mid-drag doesn't leave the sum stale.
            onVolume(volumeAtCentre(fader.getBoundingClientRect(), clientY - offset));
        };
        if (!tookCap) {
            follow(event.clientY);
        }

        const onMove = (move: PointerEvent) => {
            if (move.pointerId === pointerId) {
                follow(move.clientY);
            }
        };
        const onEnd = (end: PointerEvent) => {
            if (end.pointerId === pointerId) {
                release();
            }
        };
        const release = () => {
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', onEnd);
            document.removeEventListener('pointercancel', onEnd);
            window.removeEventListener('blur', release);
            activeDragRef.current = null;
        };
        activeDragRef.current = { pointerId, release };
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onEnd);
        document.addEventListener('pointercancel', onEnd);
        window.addEventListener('blur', release);
    };
}
