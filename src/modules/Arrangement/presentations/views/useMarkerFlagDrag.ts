import { useState } from 'react';

import { type Marker } from '../../models/Marker';

import { dragMarkerFlagTo, readMarkerBeat } from './markerFlagActions';
import { useWindowDrag } from './useWindowDrag';

type DragPreview = { markerId: string; beat: number };

/** A flag drag by whole beats: previewed live, written once on release, nothing written when cancelled. */
export const useMarkerFlagDrag = (pixelsPerBeat: number) => {
    const [preview, setPreview] = useState<DragPreview | null>(null);
    const windowDrag = useWindowDrag();

    const start = (startClientX: number, marker: Marker): void => {
        let beat = marker.beat;
        let moved = false;

        windowDrag.start({
            onMove: (event) => {
                const deltaBeats = (event.clientX - startClientX) / pixelsPerBeat;
                const nextBeat = Math.max(0, Math.round(marker.beat + deltaBeats));
                // A marker between two beats stays put until the pointer itself moves.
                if (!moved && event.clientX === startClientX) {
                    return;
                }
                moved = true;
                beat = nextBeat;
                setPreview({ markerId: marker.id, beat });
            },
            onRelease: () => {
                setPreview(null);
                // An undo during the drag may have removed the marker; a write then would drop the redo.
                if (moved && beat !== marker.beat && readMarkerBeat(marker.id) !== null) {
                    dragMarkerFlagTo(marker.id, beat);
                }
            },
            onCancel: () => setPreview(null),
        });
    };

    return { preview, start, cancel: windowDrag.cancel, isDragging: windowDrag.isDragging };
};
