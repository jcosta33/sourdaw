import { type RefObject, useRef } from 'react';

import { executeUserAppAction } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { clampMidiData7 } from '#/utils/midiData';

import { type Clip } from '../../models/Track';
import { clipDragPreviewRef, type ClipPreviewPosition, previewDirtyFlag } from '../../stores/clipDragPreviewRef';
import { inlineMidiNotePreviewRef } from '../../stores/inlineMidiNotePreviewRef';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { audioClipSlipOffsetBeats } from '../../useCases/clipEditing/audioClipSlipOffsetBeats';
import { audioClipStartTrimState } from '../../useCases/clipEditing/audioClipStartTrimState';
import { planMidiSlip } from '../../useCases/clipEditing/planMidiSlip';
import { commitInlineMidiNoteMove } from '../../useCases/timelineInteractions/commitInlineMidiNoteMove';
import { type ClipHitResult } from '../../useCases/timelineInteractions/hitTestClip/hitTestClip';
import { snapToGrid } from '../../useCases/timelineInteractions/snapToGrid';
import { canvasXToBeat } from '../helpers/timelineMouse';

type SlipDrag = {
    clipId: string;
    clipType: 'audio' | 'midi';
    startX: number;
    originalOffset: number;
};

type NoteDrag = {
    clipId: string;
    noteId: string;
    originalStartBeat: number;
    originalPitch: number;
    dragStartBeat: number;
    dragStartY: number;
    noteHeight: number;
    trackId: string;
};

type InlineGestureOwner = {
    slipDragRef: RefObject<SlipDrag | null>;
    noteDragRef: RefObject<NoteDrag | null>;
};

function clipSlipOffset(clip: Clip): number {
    if (clip.type === 'audio') {
        return audioClipSlipOffsetBeats(clip, audioClipStartTrimState.timeline(audioClipStartTrimState.captureClock()));
    }
    return clip.midiOffsetBeats ?? 0;
}

function beginInlineSlip(owner: InlineGestureOwner, x: number, clipHit: ClipHitResult): boolean {
    const state = trackStore.value;
    const track = state?.tracks.find((time) => time.id === clipHit.trackId);
    const clip = track?.clips.find((context) => context.id === clipHit.clipId);
    if (!clip) {
        return false;
    }
    owner.slipDragRef.current = {
        clipId: clip.id,
        clipType: clip.type,
        startX: x,
        originalOffset: clipSlipOffset(clip),
    };
    return true;
}

function slipPreviewPosition(clip: Clip): ClipPreviewPosition {
    const pos: ClipPreviewPosition = {
        trackId: clip.trackId,
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        audioOffsetBeats: clip.audioOffsetBeats,
        midiOffsetBeats: clip.midiOffsetBeats,
    };
    if (clip.loopOriginBeat !== undefined) {
        pos.loopOriginBeat = clip.loopOriginBeat;
    }
    return pos;
}

function ensureSlipPreview(clipId: string, clip: Clip | undefined): void {
    if (clipDragPreviewRef.current || !clip) {
        return;
    }
    clipDragPreviewRef.current = {
        positions: new Map([[clipId, slipPreviewPosition(clip)]]),
        originals: new Map([[clipId, slipPreviewPosition(clip)]]),
    };
}

function nextSlipPosition(input: {
    clip: Clip | undefined;
    clipType: 'audio' | 'midi';
    current: ClipPreviewPosition;
    original: ClipPreviewPosition;
    newOffset: number;
}): ClipPreviewPosition {
    let midiPlan: ReturnType<typeof planMidiSlip> = 'refused';
    if (input.clipType === 'midi' && input.clip) {
        midiPlan = planMidiSlip(
            {
                ...input.clip,
                midiOffsetBeats: input.original.midiOffsetBeats,
                loopOriginBeat: input.original.loopOriginBeat,
            },
            input.newOffset
        );
    }
    const nextPos: ClipPreviewPosition = {
        ...input.current,
        audioOffsetBeats: input.clipType === 'audio' ? input.newOffset : input.current.audioOffsetBeats,
        audioSlipOffsetBeats: input.clipType === 'audio' ? input.newOffset : undefined,
        midiOffsetBeats: midiPlan === 'refused' ? input.current.midiOffsetBeats : midiPlan.clip.midiOffsetBeats,
    };
    if (midiPlan !== 'refused' && midiPlan.clip.loopOriginBeat !== undefined) {
        nextPos.loopOriginBeat = midiPlan.clip.loopOriginBeat;
    } else if (midiPlan !== 'refused') {
        delete nextPos.loopOriginBeat;
    }
    return nextPos;
}

function previewInlineSlip(owner: InlineGestureOwner, x: number): void {
    const drag = owner.slipDragRef.current;
    if (!drag) {
        return;
    }
    const view = timelineViewStore.value;
    if (!view) {
        return;
    }
    const deltaBeats = (x - drag.startX) / view.pixelsPerBeat;
    const newOffset = drag.originalOffset + deltaBeats;

    const clip = trackStore.value?.tracks.flatMap((time) => time.clips).find((context) => context.id === drag.clipId);
    ensureSlipPreview(drag.clipId, clip);
    const preview = clipDragPreviewRef.current;
    const current = preview?.positions.get(drag.clipId);
    const original = preview?.originals.get(drag.clipId);
    if (preview && current && original) {
        preview.positions.set(
            drag.clipId,
            nextSlipPosition({
                clip,
                clipType: drag.clipType,
                current,
                original,
                newOffset,
            })
        );
    }
    previewDirtyFlag.value = true;
}

function commitInlineSlip(owner: InlineGestureOwner, x: number): boolean {
    const drag = owner.slipDragRef.current;
    if (!drag) {
        return false;
    }
    owner.slipDragRef.current = null;
    clipDragPreviewRef.current = null;
    previewDirtyFlag.value = true;
    const view = timelineViewStore.value;
    if (view) {
        const deltaBeats = (x - drag.startX) / view.pixelsPerBeat;
        if (Math.abs(deltaBeats) > 0.001) {
            // Dispatched through the registered action (#3641), not pushUndoEntry:
            // the handler performs the write and records the same 'Slip clip
            // content' history entry, so admission refusals surface instead of
            // vanishing.
            void executeUserAppAction({
                type: 'slipClipContent',
                payload: { clipId: drag.clipId, clipType: drag.clipType, offset: drag.originalOffset + deltaBeats },
            });
        }
    }
    return true;
}

function beginInlineNoteDrag(owner: InlineGestureOwner, clipHit: ClipHitResult, beat: number, y: number): boolean {
    if (!clipHit.noteId) {
        return false;
    }
    // R-A11: If hitting a note in an inline clip, start note drag instead of clip drag
    const notes = midiStore.value?.notesByClipId[clipHit.clipId] ?? [];
    const note = notes.find((node) => node.id === clipHit.noteId);
    if (!note) {
        return false;
    }
    owner.noteDragRef.current = {
        clipId: clipHit.clipId,
        noteId: clipHit.noteId,
        originalStartBeat: note.startBeat,
        originalPitch: note.pitch,
        dragStartBeat: beat,
        dragStartY: y,
        noteHeight: clipHit.noteHeight ?? 20,
        trackId: clipHit.trackId,
    };
    return true;
}

function previewInlineNote(owner: InlineGestureOwner, x: number, y: number): void {
    const drag = owner.noteDragRef.current;
    if (!drag) {
        return;
    }
    const deltaBeat = canvasXToBeat(x) - drag.dragStartBeat;
    const deltaPitch = Math.round((drag.dragStartY - y) / drag.noteHeight);

    const newStartBeat = snapToGrid(drag.originalStartBeat + deltaBeat);
    const newPitch = clampMidiData7(drag.originalPitch + deltaPitch);

    inlineMidiNotePreviewRef.current = {
        clipId: drag.clipId,
        noteId: drag.noteId,
        pitch: newPitch,
        startBeat: newStartBeat,
    };
    previewDirtyFlag.value = true;
}

function commitInlineNote(owner: InlineGestureOwner): boolean {
    const drag = owner.noteDragRef.current;
    if (!drag) {
        return false;
    }
    const preview = inlineMidiNotePreviewRef.current;
    owner.noteDragRef.current = null;
    inlineMidiNotePreviewRef.current = null;
    previewDirtyFlag.value = true;
    if (preview && preview.clipId === drag.clipId && preview.noteId === drag.noteId) {
        commitInlineMidiNoteMove({
            clipId: preview.clipId,
            noteId: preview.noteId,
            pitch: preview.pitch,
            startBeat: preview.startBeat,
        });
    }
    return true;
}

function hasActiveInlineSlip(owner: InlineGestureOwner): boolean {
    return owner.slipDragRef.current !== null;
}

function hasActiveInlineNote(owner: InlineGestureOwner): boolean {
    return owner.noteDragRef.current !== null;
}

function hasActiveInlineContent(owner: InlineGestureOwner): boolean {
    return hasActiveInlineSlip(owner) || hasActiveInlineNote(owner);
}

function cancelInlineContent(owner: InlineGestureOwner): boolean {
    const active = hasActiveInlineContent(owner);
    owner.slipDragRef.current = null;
    owner.noteDragRef.current = null;
    return active;
}

/**
 * Owns the two gestures that edit content inside a clip: slipping audio/MIDI
 * content and dragging an inline MIDI note. Each previews through its own ref and
 * dispatches the existing registered action on release.
 */
export function useTimelineInlineContentGestures() {
    const slipDragRef = useRef<SlipDrag | null>(null);
    const noteDragRef = useRef<NoteDrag | null>(null);
    const owner: InlineGestureOwner = { slipDragRef, noteDragRef };

    return {
        beginSlip: (x: number, clipHit: ClipHitResult): boolean => beginInlineSlip(owner, x, clipHit),
        previewSlip: (x: number): void => previewInlineSlip(owner, x),
        commitSlip: (x: number): boolean => commitInlineSlip(owner, x),
        beginNoteDrag: (clipHit: ClipHitResult, beat: number, y: number): boolean =>
            beginInlineNoteDrag(owner, clipHit, beat, y),
        previewNote: (x: number, y: number): void => previewInlineNote(owner, x, y),
        commitNote: (): boolean => commitInlineNote(owner),
        hasActiveSlip: (): boolean => hasActiveInlineSlip(owner),
        hasActiveNote: (): boolean => hasActiveInlineNote(owner),
        hasActive: (): boolean => hasActiveInlineContent(owner),
        cancel: (): boolean => cancelInlineContent(owner),
    };
}
