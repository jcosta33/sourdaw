import { type KneadClipState } from '#/modules/Knead/stores';

import {
    type KneadHandleVisibility,
    type KneadHotspot,
    type SourceWindow,
    getVisibleBlobSpan,
    sourceSecondsToX,
} from '../kneadWindowGeometry';

import { KNEAD_ROW_HEIGHT, averageKneadPitchCents } from './kneadEditorModel';

type KneadBlob = KneadClipState['blobs'][number];

export type KneadBlobHit = {
    blob: KneadBlob;
    avgCents: number;
    bx: number;
    by: number;
    bw: number;
};

type FindKneadBlobHitInput = {
    kneadState: KneadClipState | undefined;
    window: SourceWindow;
    pixelsPerSecond: number;
    height: number;
    x: number;
    y: number;
};

type KneadHotspotInput = {
    x: number;
    y: number;
    bx: number;
    by: number;
    bw: number;
    bh: number;
    handles: KneadHandleVisibility;
};

const getKneadBlobCenterY = (pitchCenterCents: number, avgCents: number, height: number): number =>
    height / 2 - ((pitchCenterCents - avgCents) / 100) * KNEAD_ROW_HEIGHT;

export const findKneadBlobHit = (input: FindKneadBlobHitInput): KneadBlobHit | null => {
    const { kneadState, window, pixelsPerSecond, height } = input;
    if (!kneadState) {
        return null;
    }
    const avgCents = averageKneadPitchCents(kneadState.blobs);
    const blob = kneadState.blobs.find((candidate) => {
        const span = getVisibleBlobSpan(candidate, window, pixelsPerSecond);
        if (!span) {
            return false;
        }
        const centerY = getKneadBlobCenterY(candidate.pitchCenterCents, avgCents, height);
        return (
            input.x >= span.x &&
            input.x <= span.x + span.width &&
            input.y >= centerY - KNEAD_ROW_HEIGHT / 2 &&
            input.y <= centerY + KNEAD_ROW_HEIGHT / 2
        );
    });
    if (!blob) {
        return null;
    }
    const bx = sourceSecondsToX(blob.startTime, window.startSeconds, pixelsPerSecond);
    const bw = (blob.endTime - blob.startTime) * pixelsPerSecond;
    const by = getKneadBlobCenterY(blob.pitchCenterCents, avgCents, height);
    return { blob, avgCents, bx, by, bw };
};

export const getKneadHotspot = (input: KneadHotspotInput): KneadHotspot => {
    const padding = 8;
    if (input.handles.left && input.x < input.bx + padding) {
        return 'LEFT';
    }
    if (input.handles.right && input.x > input.bx + input.bw - padding) {
        return 'RIGHT';
    }
    if (input.handles.pitch && input.y < input.by - input.bh / 2 + padding) {
        return 'TOP';
    }
    if (input.handles.pitch && input.y > input.by + input.bh / 2 - padding) {
        return 'BOTTOM';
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
    if (hotspot === 'TOP' || hotspot === 'BOTTOM') {
        return 'ns-resize';
    }
    if (hotspot === 'CENTER_UPPER') {
        return 'pointer';
    }
    return 'move';
};
