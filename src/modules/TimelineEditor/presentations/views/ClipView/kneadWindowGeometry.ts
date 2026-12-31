import { readTempoAtBeat } from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';
import { resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';

import { type Track } from '../../../models/TrackViewTypes';

export type KneadHotspot = 'LEFT' | 'RIGHT' | 'CENTER_UPPER' | 'CENTER_LOWER';

export type KneadDragState = {
    x: number;
    y: number;
    blobId: string;
    /** The clip and pointer the drag began with; nothing else may move or end it. */
    clipId: string;
    pointerId: number;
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

/** How wide one second of the clip is at 100% zoom. */
export const KNEAD_PIXELS_PER_SECOND = 300;

/** How wide the whole clip is at a zoom. */
export const getLogicalCanvasWidth = (windowDurationSeconds: number, zoom: number): number =>
    Math.max(1, Math.floor(windowDurationSeconds * KNEAD_PIXELS_PER_SECOND * zoom));

export type KneadHandleVisibility = {
    left: boolean;
    right: boolean;
};

export const getBlobHandleVisibility = (
    blob: { startTime: number; endTime: number },
    window: SourceWindow
): KneadHandleVisibility => ({
    left: blob.startTime >= window.startSeconds,
    right: blob.endTime <= window.endSeconds,
});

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
    windowStartSeconds: number;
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
        return { windowStartSeconds: 0, windowEndSeconds: 0 };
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
        windowStartSeconds,
        windowEndSeconds: windowStartSeconds + windowDurationSeconds,
    };
};
