import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from 'react';

import { zoomTimeline } from '../../stores/timelineViewStore';

// Pixels-of-pinch-spread → pixels-per-beat conversion for two-finger pinch zoom.
// Kept in the same range as the Ctrl+wheel pinch step (see useTimelineGestures,
// -deltaY * 0.02) so touch and trackpad pinch feel consistent (findings #81/#17).
const PINCH_ZOOM_FACTOR = 0.02;

/** Owns the at-most-two pointers that drive the canvas pinch-zoom gesture. */
export function useTimelinePinchZoom(surfaceVersion: number) {
    const pointersRef = useRef<Map<number, PointerEvent>>(new Map());

    useEffect(() => {
        if (surfaceVersion > 0) {
            pointersRef.current.clear();
        }
    }, [surfaceVersion]);

    const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        // Cap the tracked pointers at 2. A 3rd contact (e.g. finger + pencil +
        // finger) would otherwise be recorded and leak stale deltas into later
        // pinch frames (finding #60).
        if (pointersRef.current.size >= 2 && !pointersRef.current.has(event.pointerId)) {
            return;
        }
        pointersRef.current.set(event.pointerId, event.nativeEvent);
    };

    const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        if (pointersRef.current.size === 2) {
            const prev = pointersRef.current.get(event.pointerId);
            // Only update pointers we already track; ignore a 3rd contact so it
            // can't pollute the pinch distance (finding #60).
            if (!prev) {
                return;
            }
            pointersRef.current.set(event.pointerId, event.nativeEvent);
            const [p1, p2] = [...pointersRef.current.values()];
            if (!p1 || !p2) {
                return;
            }
            const prevOther = [...pointersRef.current.entries()].find(([id]) => id !== event.pointerId)?.[1];
            if (!prevOther) {
                return;
            }
            const prevDist = Math.hypot(prev.clientX - prevOther.clientX, prev.clientY - prevOther.clientY);
            const currDist = Math.hypot(p1.clientX - p2.clientX, p1.clientY - p2.clientY);
            const delta = currDist - prevDist;
            if (Math.abs(delta) > 1) {
                // Proportional zoom step to match Ctrl+wheel / trackpad gesture
                // feel (findings #81/#17), instead of a fixed ±2 ppb jump.
                zoomTimeline(delta * PINCH_ZOOM_FACTOR);
            }
        } else if (pointersRef.current.size < 2 || pointersRef.current.has(event.pointerId)) {
            // Track up to 2 pointers; ignore any beyond the first two (finding #60).
            pointersRef.current.set(event.pointerId, event.nativeEvent);
        }
    };

    const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
        pointersRef.current.delete(event.pointerId);
    };

    return { handlePointerDown, handlePointerMove, handlePointerUp };
}
