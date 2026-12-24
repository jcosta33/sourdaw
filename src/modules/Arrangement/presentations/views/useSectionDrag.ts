import { type MouseEvent, useState } from 'react';

import { type ArrangementSection } from '../../models/Marker';

import { dragSectionTo, isSectionAt, resizeSectionTo } from './sectionActions';
import { useWindowDrag } from './useWindowDrag';

const EDGE_ZONE = 6; // px from edge to detect resize handle
const MIN_DRAGGED_BEATS = 4;

type DragMode = 'move' | 'resize-left' | 'resize-right';

type DragPreview = { sectionId: string; mode: DragMode; startBeat: number; endBeat: number };

/** A section's move or edge resize by whole beats: previewed live, written once on release. */
export const useSectionDrag = (pixelsPerBeat: number, scrollX: number) => {
    const [preview, setPreview] = useState<DragPreview | null>(null);
    const [hoverEdgeId, setHoverEdgeId] = useState<string | null>(null);
    const windowDrag = useWindowDrag();

    const detectEdge = (event: MouseEvent, section: ArrangementSection): 'left' | 'right' | null => {
        const parentRect = (event.currentTarget.parentElement ?? event.currentTarget).getBoundingClientRect();
        const localX = event.clientX - parentRect.left;

        if (Math.abs(localX - (section.startBeat * pixelsPerBeat - scrollX)) <= EDGE_ZONE) {
            return 'left';
        }
        if (Math.abs(localX - (section.endBeat * pixelsPerBeat - scrollX)) <= EDGE_ZONE) {
            return 'right';
        }
        return null;
    };

    const start = (event: MouseEvent, section: ArrangementSection): void => {
        const edge = detectEdge(event, section);
        let mode: DragMode = 'move';
        if (edge === 'left') {
            mode = 'resize-left';
        } else if (edge === 'right') {
            mode = 'resize-right';
        }

        const startX = event.clientX;
        const originalStart = section.startBeat;
        const originalEnd = section.endBeat;
        let lastStart = originalStart;
        let lastEnd = originalEnd;

        const handleMouseMove = (deltaPx: number | null): void => {
            if (deltaPx === null) {
                lastStart = originalStart;
                lastEnd = originalEnd;
                setPreview(null);
                return;
            }
            const deltaBeats = deltaPx / pixelsPerBeat;

            if (mode === 'move') {
                lastStart = Math.max(0, Math.round(originalStart + deltaBeats));
                lastEnd = lastStart + (originalEnd - originalStart);
            } else if (mode === 'resize-left') {
                lastStart = Math.max(0, Math.round(originalStart + deltaBeats));
                lastEnd = originalEnd;
                // Enforce minimum duration
                if (lastEnd - lastStart < MIN_DRAGGED_BEATS) {
                    lastStart = lastEnd - MIN_DRAGGED_BEATS;
                }
            } else {
                lastStart = originalStart;
                lastEnd = Math.max(originalStart + MIN_DRAGGED_BEATS, Math.round(originalEnd + deltaBeats));
            }

            setPreview({ sectionId: section.id, mode, startBeat: lastStart, endBeat: lastEnd });
        };
        const handleMouseUp = (): void => {
            setPreview(null);
            // An undo or a collaborator may have changed or removed the section during the drag.
            if (!isSectionAt(section.id, originalStart, originalEnd)) {
                return;
            }
            if (mode === 'move') {
                if (lastStart !== originalStart) {
                    dragSectionTo(section.id, lastStart);
                }
            } else if (lastStart !== originalStart || lastEnd !== originalEnd) {
                resizeSectionTo(section.id, lastStart, lastEnd);
            }
        };

        windowDrag.start({
            startClientX: startX,
            onMove: handleMouseMove,
            onRelease: handleMouseUp,
            onCancel: () => setPreview(null),
        });
    };

    const hover = (event: MouseEvent, section: ArrangementSection): void => {
        if (windowDrag.isDragging()) {
            return;
        }
        if (detectEdge(event, section)) {
            setHoverEdgeId(section.id);
        } else if (hoverEdgeId === section.id) {
            setHoverEdgeId(null);
        }
    };

    const leave = (section: ArrangementSection): void => {
        if (hoverEdgeId === section.id && !windowDrag.isDragging()) {
            setHoverEdgeId(null);
        }
    };

    const getCursor = (sectionId: string): string => {
        if (preview?.sectionId === sectionId) {
            return preview.mode === 'move' ? 'grabbing' : 'col-resize';
        }
        if (hoverEdgeId === sectionId) {
            return 'col-resize';
        }
        return 'grab';
    };

    return { preview, start, cancel: windowDrag.cancel, hover, leave, getCursor, isDragging: windowDrag.isDragging };
};
