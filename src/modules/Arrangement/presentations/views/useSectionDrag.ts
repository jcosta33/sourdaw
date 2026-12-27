import { type MouseEvent, useState } from 'react';

import { type ArrangementSection } from '../../models/Marker';
import { getMinResizedSectionDuration } from '../../models/MarkerSectionBeats';

import { dragSectionTo, isSectionAt, resizeSectionTo } from './sectionActions';
import { getSectionBox } from './sectionBox';
import { useWindowDrag } from './useWindowDrag';

const EDGE_ZONE = 6; // px from edge to detect resize handle

type DragMode = 'move' | 'resize-left' | 'resize-right';

type BeatSpan = { startBeat: number; endBeat: number };

type DragPreview = BeatSpan & { sectionId: string; mode: DragMode };

/** The section edge within reach of a point `localX` pixels into the bar. */
function getEdgeAt(
    localX: number,
    section: BeatSpan,
    view: { pixelsPerBeat: number; scrollX: number; viewWidth: number }
): 'left' | 'right' | null {
    const box = getSectionBox(section, view, true);
    if (!box) {
        return null;
    }
    const leftEdge = section.startBeat * view.pixelsPerBeat - view.scrollX;
    if (box.isStartInView && leftEdge <= view.viewWidth && Math.abs(localX - leftEdge) <= EDGE_ZONE) {
        return 'left';
    }
    const rightEdge = section.endBeat * view.pixelsPerBeat - view.scrollX;
    if (box.isEndInView && rightEdge >= 0 && Math.abs(localX - rightEdge) <= EDGE_ZONE) {
        return 'right';
    }
    return null;
}

function getDragMode(edge: 'left' | 'right' | null): DragMode {
    if (edge === 'left') {
        return 'resize-left';
    }
    if (edge === 'right') {
        return 'resize-right';
    }
    return 'move';
}

/** Where a drag of `deltaBeats` leaves a section, on whole beats. */
function getDraggedSpan(mode: DragMode, original: BeatSpan, deltaBeats: number): BeatSpan {
    if (mode === 'move') {
        const startBeat = Math.max(0, Math.round(original.startBeat + deltaBeats));
        return { startBeat, endBeat: startBeat + (original.endBeat - original.startBeat) };
    }
    const minDuration = getMinResizedSectionDuration(original.endBeat - original.startBeat);
    if (mode === 'resize-left') {
        const startBeat = Math.max(0, Math.round(original.startBeat + deltaBeats));
        const endBeat = original.endBeat;
        if (endBeat - startBeat < minDuration) {
            return { startBeat: Math.max(0, endBeat - minDuration), endBeat };
        }
        return { startBeat, endBeat };
    }
    const endBeat = Math.max(original.startBeat + minDuration, Math.round(original.endBeat + deltaBeats));
    return { startBeat: original.startBeat, endBeat };
}

/** A section's move or edge resize by whole beats: previewed live, written once on release. */
export const useSectionDrag = (pixelsPerBeat: number, scrollX: number, viewWidth: number) => {
    const [preview, setPreview] = useState<DragPreview | null>(null);
    const [hoverEdgeId, setHoverEdgeId] = useState<string | null>(null);
    const windowDrag = useWindowDrag();

    const detectEdge = (event: MouseEvent, section: ArrangementSection): 'left' | 'right' | null => {
        const parentRect = (event.currentTarget.parentElement ?? event.currentTarget).getBoundingClientRect();
        return getEdgeAt(event.clientX - parentRect.left, section, { pixelsPerBeat, scrollX, viewWidth });
    };

    const start = (event: MouseEvent, section: ArrangementSection): void => {
        const mode = getDragMode(detectEdge(event, section));
        const startX = event.clientX;
        const original = { startBeat: section.startBeat, endBeat: section.endBeat };
        let last = original;

        const handleMouseMove = (deltaPx: number | null): void => {
            if (deltaPx === null) {
                last = original;
                setPreview(null);
                return;
            }
            last = getDraggedSpan(mode, original, deltaPx / pixelsPerBeat);
            setPreview({ sectionId: section.id, mode, ...last });
        };
        const handleMouseUp = (): void => {
            setPreview(null);
            // An undo or a collaborator may have changed or removed the section during the drag.
            if (!isSectionAt(section.id, original.startBeat, original.endBeat)) {
                return;
            }
            if (mode === 'move') {
                if (last.startBeat !== original.startBeat) {
                    dragSectionTo(section.id, last.startBeat);
                }
            } else if (last.startBeat !== original.startBeat || last.endBeat !== original.endBeat) {
                resizeSectionTo(section.id, last.startBeat, last.endBeat);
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
