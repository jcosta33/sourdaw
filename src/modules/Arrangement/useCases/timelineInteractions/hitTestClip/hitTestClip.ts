import {
    findInlineMidiNoteAt,
    resolveInlineMidiPointer,
    resolveMidiClipFrame,
    resolveMidiPitchWindow,
} from '../../../models/InlineMidiGeometry';
import { getRenderedTrackTops, VARIATION_LANE_HEIGHT } from '../../../models/TimelineTrackExtent';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { buildTimelineRenderModel } from '../../buildTimelineRenderModel';
import { getTrackAtY } from '../getTrackAtY';

import type { TrackRenderModel } from '../../../models/TimelineRenderModel';

export type ClipHitResult = {
    clipId: string;
    trackId: string;
    noteId?: string;
    pitch?: number;
    /** Inline MIDI clips only: the arrangement beat under the pointer. */
    pointerBeat?: number;
    noteHeight?: number;
};

function hitTestVariationLanes(
    track: TrackRenderModel,
    trackYOffset: number,
    contentY: number,
    beat: number
): ClipHitResult | null {
    const variationLanes = track.variationLanes;
    if (!variationLanes || variationLanes.length === 0) {
        return null;
    }

    for (let index = 0; index < variationLanes.length; index++) {
        const lane = variationLanes[index];
        if (!lane) {
            continue;
        }
        const ly = trackYOffset + track.height + index * VARIATION_LANE_HEIGHT;
        if (contentY < ly || contentY >= ly + VARIATION_LANE_HEIGHT) {
            continue;
        }
        for (let i = lane.clips.length - 1; i >= 0; i--) {
            const clip = lane.clips[i];
            if (clip && beat >= clip.startBeat && beat < clip.endBeat) {
                return { clipId: clip.id, trackId: track.id };
            }
        }
    }

    return null;
}

export function hitTestClip(canvasX: number, canvasY: number): ClipHitResult | null {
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

    const pixelsPerBeat = viewState.pixelsPerBeat;
    const scrollX = viewState.scrollX;
    const viewportStartBeat = scrollX / pixelsPerBeat;
    const beat = canvasX / pixelsPerBeat + viewportStartBeat;

    const trackYOffset = getRenderedTrackTops(model.tracks)[hit.index];
    if (trackYOffset === undefined) {
        return null;
    }

    // H3: Hit testing for variation lanes
    if (contentY >= trackYOffset + track.height) {
        return hitTestVariationLanes(track, trackYOffset, contentY, beat);
    }

    for (let i = track.clips.length - 1; i >= 0; i--) {
        const clip = track.clips[i];
        if (!clip || beat < clip.startBeat || beat >= clip.endBeat) {
            continue;
        }

        // R-A11: Hit test for individual notes if inline editing is active
        if (!clip.isInlineEditing || clip.type !== 'midi') {
            return { clipId: clip.id, trackId: track.id };
        }

        const frame = resolveMidiClipFrame(
            true,
            (clip.startBeat - viewportStartBeat) * pixelsPerBeat,
            (clip.endBeat - clip.startBeat) * pixelsPerBeat,
            trackYOffset,
            track.height
        );

        const note = findInlineMidiNoteAt(clip, frame, canvasX, contentY);
        if (note) {
            return {
                clipId: clip.id,
                trackId: track.id,
                noteId: note.noteId,
                pitch: note.pitch,
                noteHeight: resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight).rowHeight,
            };
        }

        const pointer = resolveInlineMidiPointer(clip, frame, canvasX, contentY);
        if (pointer && pointer.pitch !== null) {
            return {
                clipId: clip.id,
                trackId: track.id,
                pointerBeat: pointer.pointerBeat,
                pitch: pointer.pitch,
            };
        }

        return { clipId: clip.id, trackId: track.id };
    }

    return null;
}
