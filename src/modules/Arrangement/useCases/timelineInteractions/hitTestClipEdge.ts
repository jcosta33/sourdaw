import { getRenderedTrackTops } from '../../models/TimelineTrackExtent';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { buildTimelineRenderModel } from '../buildTimelineRenderModel';

import { getTrackAtY } from './getTrackAtY';

import type { TrackRenderModel } from '../../models/TimelineRenderModel';

export type ClipEdge = 'left' | 'right' | 'body';

const EDGE_THRESHOLD_PX = 10;

function classifyClipEdge(canvasX: number, clipStartPx: number, clipEndPx: number): ClipEdge {
    if (canvasX - clipStartPx < EDGE_THRESHOLD_PX) {
        return 'left';
    }
    if (clipEndPx - canvasX < EDGE_THRESHOLD_PX) {
        return 'right';
    }
    return 'body';
}

function findTopClipAtBeat(
    clips: TrackRenderModel['clips'],
    beat: number
): TrackRenderModel['clips'][number] | undefined {
    for (let i = clips.length - 1; i >= 0; i--) {
        const clip = clips[i];
        if (clip && beat >= clip.startBeat && beat <= clip.endBeat) {
            return clip;
        }
    }
    return undefined;
}

export function hitTestClipEdge(
    canvasX: number,
    canvasY: number
): { clipId: string; trackId: string; edge: ClipEdge } | null {
    const viewState = timelineViewStore.value;
    const model = buildTimelineRenderModel();
    if (!viewState || !model) {
        return null;
    }

    const contentY = Math.max(0, canvasY + (viewState.scrollY ?? 0));
    const hit = getTrackAtY(model.tracks, contentY);
    if (!hit) {
        return null;
    }

    const track = model.tracks[hit.index];
    if (!track) {
        return null;
    }

    // Variation lanes sit under the row and have no clip edges of their own.
    const trackTop = getRenderedTrackTops(model.tracks)[hit.index];
    if (trackTop === undefined || contentY >= trackTop + track.height) {
        return null;
    }

    const viewportStartBeat = viewState.scrollX / viewState.pixelsPerBeat;
    const beat = canvasX / viewState.pixelsPerBeat + viewportStartBeat;

    const clip = findTopClipAtBeat(track.clips, beat);
    if (!clip) {
        return null;
    }

    const clipStartPx = (clip.startBeat - viewportStartBeat) * viewState.pixelsPerBeat;
    const clipEndPx = (clip.endBeat - viewportStartBeat) * viewState.pixelsPerBeat;

    return {
        clipId: clip.id,
        trackId: track.id,
        edge: classifyClipEdge(canvasX, clipStartPx, clipEndPx),
    };
}
