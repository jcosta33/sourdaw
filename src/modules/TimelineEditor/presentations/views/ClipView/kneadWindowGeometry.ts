import { readTempoAtBeat } from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';
import { resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';

import { type Track } from '../../../models/TrackViewTypes';

export type KneadHotspot = 'BODY' | 'TOP' | 'BOTTOM' | 'LEFT' | 'RIGHT' | 'CENTER_UPPER' | 'CENTER_LOWER';

export type KneadDragState = {
    x: number;
    y: number;
    blobId: string;
    hotspot: KneadHotspot;
    startCents: number;
    startTime: number;
    endTime: number;
};

export const sourceSecondsToX = (sourceSeconds: number, windowStartSeconds: number, pixelsPerSecond: number): number =>
    (sourceSeconds - windowStartSeconds) * pixelsPerSecond;

export type SourceWindow = {
    startSeconds: number;
    endSeconds: number;
};

const MAX_CANVAS_DIMENSION = 32_767;
const MAX_CANVAS_AREA = 268_435_456;

export const getLogicalCanvasWidth = (windowDurationSeconds: number, zoom: number): number =>
    Math.max(1, Math.floor(windowDurationSeconds * 300 * zoom));

export const getBackingCanvasWidth = (logicalWidth: number, height: number): number =>
    Math.max(1, Math.min(logicalWidth, MAX_CANVAS_DIMENSION, Math.floor(MAX_CANVAS_AREA / Math.max(1, height))));

export type KneadHandleVisibility = {
    left: boolean;
    right: boolean;
    pitch: boolean;
};

export const getBlobHandleVisibility = (
    blob: { startTime: number; endTime: number },
    window: SourceWindow
): KneadHandleVisibility => {
    const centerSeconds = (blob.startTime + blob.endTime) / 2;
    return {
        left: blob.startTime >= window.startSeconds,
        right: blob.endTime <= window.endSeconds,
        pitch: centerSeconds >= window.startSeconds && centerSeconds <= window.endSeconds,
    };
};

export const getVisibleBlobSpan = (
    blob: { startTime: number; endTime: number },
    window: SourceWindow,
    pixelsPerSecond: number
): { x: number; width: number } | null => {
    const visibleStart = Math.max(blob.startTime, window.startSeconds);
    const visibleEnd = Math.min(blob.endTime, window.endSeconds);
    if (visibleEnd <= visibleStart) {
        return null;
    }
    return {
        x: sourceSecondsToX(visibleStart, window.startSeconds, pixelsPerSecond),
        width: (visibleEnd - visibleStart) * pixelsPerSecond,
    };
};

export type ClipWindow = {
    clipStartBeat: number;
    windowStartSeconds: number;
    windowDurationSeconds: number;
    windowEndSeconds: number;
};

export const resolveClipWindow = (
    track: Track | undefined,
    clipId: string,
    tempoChanges: Parameters<typeof secondsBetweenBeats>[0],
    transportTempo: number
): ClipWindow => {
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    if (!clip) {
        return { clipStartBeat: 0, windowStartSeconds: 0, windowDurationSeconds: 0, windowEndSeconds: 0 };
    }
    const clipStartBeat = Number.isFinite(clip.startBeat) ? clip.startBeat : 0;
    const clipEndBeat = Number.isFinite(clip.endBeat) ? clip.endBeat : clipStartBeat;
    const tempoAtClipStart = readTempoAtBeat({
        beat: clipStartBeat,
        clock: { tempo: transportTempo, changes: tempoChanges },
    });
    const windowStartSeconds = resolveAudioSourceOffsetSeconds(clip, tempoAtClipStart);
    const windowDurationSeconds = Math.max(
        0,
        secondsBetweenBeats(tempoChanges, clipStartBeat, clipEndBeat, transportTempo)
    );
    return {
        clipStartBeat,
        windowStartSeconds,
        windowDurationSeconds,
        windowEndSeconds: windowStartSeconds + windowDurationSeconds,
    };
};
