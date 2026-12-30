import { useEffect, useRef, useState } from 'react';

const PRESSED_IN_MS = 120;

/** Which pads are pressed in by a hit of the last moment. */
export function useStruckPads(liveCount: number) {
    const [struckPads, setStruckPads] = useState(() => new Set<number>());
    const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

    const liveStruckPads = new Set(struckPads);
    for (const index of struckPads) {
        if (index >= liveCount) {
            liveStruckPads.delete(index);
        }
    }
    if (liveStruckPads.size !== struckPads.size) {
        setStruckPads(liveStruckPads);
    }

    function strike(index: number): void {
        setStruckPads((previous) => new Set(previous).add(index));
        const existingTimer = timersRef.current.get(index);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        timersRef.current.set(
            index,
            setTimeout(() => {
                setStruckPads((previous) => {
                    const next = new Set(previous);
                    next.delete(index);
                    return next;
                });
                timersRef.current.delete(index);
            }, PRESSED_IN_MS)
        );
    }

    useEffect(() => {
        for (const [index, timer] of timersRef.current) {
            if (index >= liveCount) {
                clearTimeout(timer);
                timersRef.current.delete(index);
            }
        }
    }, [liveCount]);

    useEffect(() => {
        const pending = timersRef.current;
        return () => {
            for (const timer of pending.values()) {
                clearTimeout(timer);
            }
        };
    }, []);

    return { struckPads, strike };
}
