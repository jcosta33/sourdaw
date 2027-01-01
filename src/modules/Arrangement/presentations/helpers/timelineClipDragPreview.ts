import { type TimelineRenderModel } from '../../models/TimelineRenderModel';
import { type Clip, type Track } from '../../models/Track';
import { type ClipDragPreview, type ClipPreviewPosition } from '../../stores/clipDragPreviewRef';
import { type DragState } from '../../useCases/timelineInteractions/beginClipDrag';
import { clipDropRejectionReason } from '../../useCases/timelineInteractions/clipDropRejectionReason';
import { isClipDropCompatible } from '../../useCases/timelineInteractions/isClipDropCompatible';

import { previewClipMovePosition } from './clipMovePreview';
import { previewEndTrimPosition } from './trimEndPreview';
import { previewAudioSource, resolveTrimStartPreviewPosition } from './trimStartPreview';

import type { audioClipStartTrimState } from '../../useCases/clipEditing/audioClipStartTrimState';

export type TimelineClipDragContext = {
    types: Map<string, 'audio' | 'midi'>;
    locked: Set<string>;
    audioSources: Map<string, Clip>;
    midiSources: Map<string, Clip>;
    audioClock: ReturnType<typeof audioClipStartTrimState.captureClock>;
};

/**
 * Captures the originals, clip types, locked membership and source facets for the
 * clips a pressed drag gesture will preview. Locked clips stay out of the preview
 * so they never appear to move during the gesture.
 */
export function captureTimelineClipDragPreview(input: {
    tracks: readonly Track[];
    clipIds: readonly string[];
    audioClock: TimelineClipDragContext['audioClock'];
}): { preview: ClipDragPreview; context: TimelineClipDragContext } {
    const originals = new Map<string, ClipPreviewPosition>();
    const types = new Map<string, 'audio' | 'midi'>();
    const locked = new Set<string>();
    const audioSources = new Map<string, Clip>();
    const midiSources = new Map<string, Clip>();
    for (const time of input.tracks) {
        for (const clip of time.clips) {
            if (input.clipIds.includes(clip.id)) {
                originals.set(clip.id, {
                    trackId: time.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    audioOffsetBeats: clip.audioOffsetBeats,
                    ...previewAudioSource(clip),
                    midiOffsetBeats: clip.midiOffsetBeats,
                });
                if (clip.type === 'audio') {
                    audioSources.set(clip.id, structuredClone(clip));
                } else {
                    midiSources.set(clip.id, structuredClone(clip));
                }
                types.set(clip.id, clip.type);
                if (clip.locked) {
                    locked.add(clip.id);
                }
            }
        }
    }
    // Locked clips never enter the preview: they stay put for the whole gesture
    // rather than being silently skipped at commit.
    const positions = new Map(Array.from(originals).filter(([id]) => !locked.has(id)));
    return {
        preview: { positions, originals },
        context: { types, locked, audioSources, midiSources, audioClock: input.audioClock },
    };
}

/**
 * Resolves the preview positions for a move/duplicate drag over a track row.
 * Every dragged clip keeps its distance from the anchor clip's track; a destination
 * that would leave the track list clamps to the nearest edge track, and a locked or
 * incompatible drop holds the clip at its origin and reports why.
 */
export function previewTimelineClipMove(input: {
    preview: ClipDragPreview;
    context: TimelineClipDragContext | null;
    tracks: TimelineRenderModel['tracks'];
    selectedIds: readonly string[];
    drag: DragState;
    targetTrack: TimelineRenderModel['tracks'][number];
    targetIndex: number;
    snappedBeat: number;
}): { reason: string | null; clipIds: Set<string> } {
    const { preview, context, tracks, selectedIds, drag, targetTrack, targetIndex, snappedBeat } = input;
    const locked = context?.locked ?? new Set<string>();
    const types = context?.types ?? new Map<string, 'audio' | 'midi'>();
    const rejected = new Set<string>();
    let rejectReason: string | null = null;

    const primaryOrig = preview.originals.get(drag.clipId);
    const anchorIndex = primaryOrig ? tracks.findIndex((track) => track.id === primaryOrig.trackId) : -1;
    const destinationFor = (orig: ClipPreviewPosition): (typeof tracks)[number] => {
        const origIndex = tracks.findIndex((track) => track.id === orig.trackId);
        if (origIndex < 0 || anchorIndex < 0 || targetIndex < 0) {
            return targetTrack;
        }
        const offset = targetIndex - anchorIndex;
        const clamped = Math.max(0, Math.min(tracks.length - 1, origIndex + offset));
        return tracks[clamped] ?? targetTrack;
    };

    const previewClip = (id: string, startBeat: number): void => {
        const orig = preview.originals.get(id);
        if (!orig) {
            return;
        }
        if (locked.has(id)) {
            // Locked clips stay put for the whole gesture.
            rejected.add(id);
            rejectReason = rejectReason ?? 'Locked clips stay in place';
            return;
        }
        const destination = destinationFor(orig);
        const clipType = types.get(id);
        if (clipType && !isClipDropCompatible(clipType, destination.kind)) {
            // Rejected destination: hold the clip at its origin so
            // the preview never shows it landing somewhere it can't.
            preview.positions.set(id, orig);
            rejected.add(id);
            rejectReason = rejectReason ?? clipDropRejectionReason(destination.kind);
            return;
        }
        preview.positions.set(id, previewClipMovePosition(orig, destination, startBeat));
    };

    if (selectedIds.length > 1 && selectedIds.includes(drag.clipId) && primaryOrig) {
        const beatDelta = snappedBeat - primaryOrig.startBeat;
        for (const id of selectedIds) {
            const orig = preview.originals.get(id);
            if (orig) {
                previewClip(id, Math.max(0, orig.startBeat + beatDelta));
            }
        }
    } else if (primaryOrig) {
        previewClip(drag.clipId, snappedBeat);
    }

    return { reason: rejectReason, clipIds: rejected };
}

/** Mirrors the trim-start commit's content offsets and loop anchor under the moving edge. */
export function previewTimelineTrimStart(input: {
    preview: ClipDragPreview;
    context: TimelineClipDragContext | null;
    drag: DragState;
    newStart: number;
}): boolean {
    const orig = input.preview.originals.get(input.drag.clipId);
    if (!orig) {
        return false;
    }
    const nextPosition = resolveTrimStartPreviewPosition({
        orig,
        newStart: input.newStart,
        clipType: input.context?.types.get(input.drag.clipId),
        audioSource: input.context?.audioSources.get(input.drag.clipId),
        midiSource: input.context?.midiSources.get(input.drag.clipId),
        audioClock: input.context?.audioClock,
    });
    if (!nextPosition) {
        return false;
    }
    input.preview.positions.set(input.drag.clipId, nextPosition);
    return true;
}

export function previewTimelineClipStretch(input: {
    preview: ClipDragPreview;
    drag: DragState;
    clip: Clip | undefined;
    newEnd: number;
}): boolean {
    const orig = input.preview.originals.get(input.drag.clipId);
    if (!orig) {
        return false;
    }
    input.preview.positions.set(input.drag.clipId, previewEndTrimPosition(orig, input.clip, input.newEnd));
    return true;
}
