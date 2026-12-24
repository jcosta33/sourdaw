import { useEffect, useRef, useState } from 'react';

import { type Marker } from '../../models/Marker';
import { registerTimelineGestureCanceler } from '../../useCases/timelineInteractions/registerTimelineGestureCanceler';

import { dragMarkerFlagTo } from './markerFlagActions';

type DragPreview = { markerId: string; beat: number };

/** A flag drag by whole beats: previewed live, written once on release, nothing written when cancelled. */
export const useMarkerFlagDrag = (pixelsPerBeat: number) => {
    const [preview, setPreview] = useState<DragPreview | null>(null);
    /** Detaches the drag in flight; null when there is none. */
    const detachRef = useRef<(() => void) | null>(null);

    useEffect(() => () => detachRef.current?.(), []);

    const cancel = (): boolean => {
        if (!detachRef.current) {
            return false;
        }
        detachRef.current();
        setPreview(null);
        return true;
    };

    const start = (startClientX: number, marker: Marker): void => {
        detachRef.current?.();
        let beat = marker.beat;
        let moved = false;

        const handleMouseMove = (event: MouseEvent): void => {
            const deltaBeats = (event.clientX - startClientX) / pixelsPerBeat;
            const nextBeat = Math.max(0, Math.round(marker.beat + deltaBeats));
            // A marker between two beats stays put until the pointer itself moves.
            if (!moved && event.clientX === startClientX) {
                return;
            }
            moved = true;
            beat = nextBeat;
            setPreview({ markerId: marker.id, beat });
        };
        const handleMouseUp = (): void => {
            detach();
            setPreview(null);
            if (moved && beat !== marker.beat) {
                dragMarkerFlagTo(marker.id, beat);
            }
        };
        const abandon = (): void => {
            detach();
            setPreview(null);
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                abandon();
            }
        };
        const unregister = registerTimelineGestureCanceler(() => {
            abandon();
            return true;
        });
        const detach = (): void => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
            window.removeEventListener('blur', abandon);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            unregister();
            detachRef.current = null;
        };

        detachRef.current = detach;
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        window.addEventListener('blur', abandon);
        document.addEventListener('visibilitychange', handleVisibilityChange);
    };

    return { preview, start, cancel, isDragging: (): boolean => detachRef.current !== null };
};
