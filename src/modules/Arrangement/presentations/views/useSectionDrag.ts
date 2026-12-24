import { type MouseEvent, useEffect, useRef, useState } from 'react';

import { type ArrangementSection } from '../../models/Marker';

import { dragSectionTo, resizeSectionTo } from './sectionActions';

const EDGE_ZONE = 6; // px from edge to detect resize handle
const MIN_DRAGGED_BEATS = 4;

type DragMode = 'move' | 'resize-left' | 'resize-right';

type DragPreview = { sectionId: string; mode: DragMode; startBeat: number; endBeat: number };

/** A section's move or edge resize by whole beats: previewed live, written once on release. */
export const useSectionDrag = (pixelsPerBeat: number, scrollX: number) => {
    const [preview, setPreview] = useState<DragPreview | null>(null);
    const [hoverEdgeId, setHoverEdgeId] = useState<string | null>(null);
    /** Detaches the drag in flight; null when there is none. */
    const detachRef = useRef<(() => void) | null>(null);

    useEffect(() => () => detachRef.current?.(), []);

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

    const cancel = (): void => {
        detachRef.current?.();
        setPreview(null);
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

        const handleMouseMove = (moveEvent: globalThis.MouseEvent): void => {
            const deltaBeats = (moveEvent.clientX - startX) / pixelsPerBeat;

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
        const detach = (): void => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
            detachRef.current = null;
        };
        const handleMouseUp = (): void => {
            if (mode === 'move') {
                if (lastStart !== originalStart) {
                    dragSectionTo(section.id, lastStart);
                }
            } else if (lastStart !== originalStart || lastEnd !== originalEnd) {
                resizeSectionTo(section.id, lastStart, lastEnd);
            }
            detach();
            setPreview(null);
        };

        detachRef.current = detach;
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    };

    const hover = (event: MouseEvent, section: ArrangementSection): void => {
        if (detachRef.current) {
            return;
        }
        if (detectEdge(event, section)) {
            setHoverEdgeId(section.id);
        } else if (hoverEdgeId === section.id) {
            setHoverEdgeId(null);
        }
    };

    const leave = (section: ArrangementSection): void => {
        if (hoverEdgeId === section.id && !detachRef.current) {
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

    return { preview, start, cancel, hover, leave, getCursor, isDragging: (): boolean => detachRef.current !== null };
};
