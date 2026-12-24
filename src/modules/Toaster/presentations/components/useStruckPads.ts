import { useEffect, useRef, useState } from 'react';

const PRESSED_IN_MS = 120;

/** Which pads are pressed in by a hit of the last moment. */
export function useStruckPads(liveCount: number) {
    const [struckPads, setStruckPads] = useState<Set<number>>(new Set());
    const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

    function strike(index: number): void {
        setStruckPads((previous) => new Set(previous).add(index));
        const existingTimer = timers.current.get(index);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        timers.current.set(
            index,
            setTimeout(() => {
                setStruckPads((previous) => {
                    const next = new Set(previous);
                    next.delete(index);
                    return next;
                });
                timers.current.delete(index);
            }, PRESSED_IN_MS)
        );
    }

    // Prune the pending timer for any pad that leaves the rendered list so its deferred callback can't set
    // state for a removed pad (Finding #33). A stale entry left in the set for a departed index is
    // harmless — it is only read for live indices.
    useEffect(() => {
        for (const [index, timer] of timers.current) {
            if (index >= liveCount) {
                clearTimeout(timer);
                timers.current.delete(index);
            }
        }
    }, [liveCount]);

    useEffect(() => {
        const pending = timers.current;
        return () => {
            for (const timer of pending.values()) {
                clearTimeout(timer);
            }
        };
    }, []);

    return { struckPads, strike };
}
