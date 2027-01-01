import { type KneadClipState } from '#/modules/Knead/stores';

import { type KneadHandleVisibility, type KneadHotspot, getVisibleBlobSpan } from '../kneadWindowGeometry';

import { type KneadView, isInKneadRows, kneadCentsToY, kneadSecondsToX } from './kneadEditorModel';

type KneadBlob = KneadClipState['blobs'][number];

export type KneadBlobHit = {
    blob: KneadBlob;
    bx: number;
    by: number;
    bw: number;
};

type FindKneadBlobHitInput = {
    kneadState: KneadClipState | undefined;
    view: KneadView;
    x: number;
    y: number;
};

type KneadHotspotInput = {
    x: number;
    y: number;
    bx: number;
    by: number;
    bw: number;
    handles: KneadHandleVisibility;
};

export const findKneadBlobHit = ({ kneadState, view, x, y }: FindKneadBlobHitInput): KneadBlobHit | null => {
    if (!kneadState || !isInKneadRows(view, y)) {
        return null;
    }
    const blob = kneadState.blobs.find((candidate) => {
        const span = getVisibleBlobSpan(candidate, view.window, view.pixelsPerSecond);
        if (!span) {
            return false;
        }
        const left = span.x - view.scrollLeft;
        const centerY = kneadCentsToY(view, candidate.pitchCenterCents);
        return x >= left && x <= left + span.width && Math.abs(y - centerY) <= view.rowHeight / 2;
    });
    if (!blob) {
        return null;
    }
    return {
        blob,
        bx: kneadSecondsToX(view, blob.startTime),
        by: kneadCentsToY(view, blob.pitchCenterCents),
        bw: (blob.endTime - blob.startTime) * view.pixelsPerSecond,
    };
};

export const getKneadHotspot = (input: KneadHotspotInput): KneadHotspot => {
    const padding = 8;
    if (input.handles.left && input.x < input.bx + padding) {
        return 'LEFT';
    }
    if (input.handles.right && input.x > input.bx + input.bw - padding) {
        return 'RIGHT';
    }
    if (input.y < input.by) {
        return 'CENTER_UPPER';
    }
    return 'CENTER_LOWER';
};

export const getKneadCursorForHotspot = (hotspot: KneadHotspot): string => {
    if (hotspot === 'LEFT' || hotspot === 'RIGHT') {
        return 'ew-resize';
    }
    if (hotspot === 'CENTER_UPPER') {
        return 'pointer';
    }
    return 'move';
};
