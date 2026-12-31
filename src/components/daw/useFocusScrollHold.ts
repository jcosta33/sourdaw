import { useEffect, useRef } from 'react';

/**
 * Covers the scroll that focusing something out of view causes, which would close its tooltip. The browser sends
 * that scroll event in the next frame, ahead of the frame callbacks, so a hold ends with the next frame.
 */
export const useFocusScrollHold = (): { start: () => void; release: () => void; isHeld: () => boolean } => {
    const frameRef = useRef(0);

    const release = (): void => {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = 0;
    };
    const start = (): void => {
        release();
        frameRef.current = requestAnimationFrame(() => {
            frameRef.current = 0;
        });
    };
    const isHeld = (): boolean => frameRef.current !== 0;

    useEffect(
        () => () => {
            cancelAnimationFrame(frameRef.current);
            frameRef.current = 0;
        },
        []
    );

    return { start, release, isHeld };
};
