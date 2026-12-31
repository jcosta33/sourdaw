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

/** How wide the whole clip is at a zoom. */
export const getLogicalCanvasWidth = (windowDurationSeconds: number, zoom: number): number =>
    Math.max(1, Math.floor(windowDurationSeconds * 300 * zoom));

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
