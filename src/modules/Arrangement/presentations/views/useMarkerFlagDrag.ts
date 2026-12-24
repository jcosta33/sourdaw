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

        windowDrag.start({
            startClientX,
            onMove: (deltaPx) => {
                if (deltaPx === null) {
                    beat = marker.beat;
                    setPreview(null);
                    return;
                }
                beat = Math.max(0, Math.round(marker.beat + deltaPx / pixelsPerBeat));
                setPreview({ markerId: marker.id, beat });
            },
            onRelease: () => {
                setPreview(null);
                // An undo or a collaborator may have moved or removed the marker during the drag.
                if (beat !== marker.beat && readMarkerBeat(marker.id) === marker.beat) {
                    dragMarkerFlagTo(marker.id, beat);
                }
            },
            onCancel: () => setPreview(null),
        });
    };

    return { preview, start, cancel: windowDrag.cancel, isDragging: windowDrag.isDragging };
};
