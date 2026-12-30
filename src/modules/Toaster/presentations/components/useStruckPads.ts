import { useEffect, useRef, useState } from 'react';

const PRESSED_IN_MS = 120;

/** Which pads are pressed in by a hit of the last moment. */
export function useStruckPads(liveCount: number) {
    const [struckPads, setStruckPads] = useState(() => new Set<number>());
    const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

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

        setStruckPads((previous) => {
            const departed = [...previous].filter((index) => index >= liveCount);
            if (departed.length === 0) {
                return previous;
            }

            const next = new Set(previous);
            for (const index of departed) {
                next.delete(index);
            }
            return next;
        });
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
