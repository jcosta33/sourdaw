import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

import { capCentreAt, volumeAtCentre } from './faderTravel';

type FaderGrab = {
    volume: number;
    onVolume: (volume: number) => void;
};

export type StartFaderDrag = (event: ReactPointerEvent<HTMLElement>, grab: FaderGrab) => void;

/** One drag at a time for a set of faders: a new press, or the set leaving the screen, ends the last. */
export function useFaderDrag(): StartFaderDrag {
    const activeDragCleanupRef = useRef<(() => void) | null>(null);

    useEffect(
        () => () => {
            activeDragCleanupRef.current?.();
        },
        []
    );

    return (event, { volume, onVolume }) => {
        activeDragCleanupRef.current?.();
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

        const onMove = (move: PointerEvent) => follow(move.clientY);
        const release = () => {
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', release);
            document.removeEventListener('pointercancel', release);
            window.removeEventListener('blur', release);
            if (activeDragCleanupRef.current === release) {
                activeDragCleanupRef.current = null;
            }
        };
        activeDragCleanupRef.current = release;
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', release);
        document.addEventListener('pointercancel', release);
        window.addEventListener('blur', release);
    };
}
