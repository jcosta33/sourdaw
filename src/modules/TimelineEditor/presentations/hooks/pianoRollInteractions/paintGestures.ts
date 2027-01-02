import { pushUndoEntry } from '#/modules/Command/useCases';
import { addMidiNote, removeMidiNote } from '#/modules/MIDI/useCases';

import { pianoRollXToBeat } from '../../helpers/audibleNoteWindow';
import { getDefaultNoteVelocity } from '../../helpers/getDefaultNoteVelocity';
import { type DragState } from '../../helpers/pianoRollConstants';

import {
    type PianoRollInteractionContext,
    appendNotesToClip,
    cellStartAtPointer,
    createDragState,
    insertFrozenNote,
    isStampedCell,
    resolveInteractionClipFloor,
    resolveInteractionSongGridOrigin,
    snapToGrid,
} from './interactionModel';

export function insertStepInputNote(ctx: PianoRollInteractionContext, pitch: number): void {
    const { args, targets } = ctx;
    const velocity = getDefaultNoteVelocity();
    const inserted = insertFrozenNote({
        takeProjections: args.takeProjections,
        ownerClipId: targets.targetClipId,
        beat: args.stepBeat,
        pitch,
        duration: args.gridSnap,
        velocity,
    });
    if (!inserted) {
        const note = addMidiNote(targets.targetClipId, pitch, args.stepBeat, args.gridSnap, velocity);
        pushUndoEntry(
            'Add MIDI note',
            () => removeMidiNote(targets.targetClipId, note.id),
            () => appendNotesToClip(targets.targetClipId, [note])
        );
    }
    args.setStepBeat((prev) => prev + args.gridSnap);
    args.setSelectedNoteIds(new Set());
}

export function beginPaintNoteGesture(ctx: PianoRollInteractionContext, x: number, pitch: number, noteY: number): void {
    const { args, refs, targets } = ctx;
    const floor = resolveInteractionClipFloor(args, targets.targetClipId);
    const gridOrigin = resolveInteractionSongGridOrigin(args, targets.targetClipId);
    const beat = Math.max(
        floor,
        cellStartAtPointer(args.gridSnap, pianoRollXToBeat(x, args.beatWidth, args.originBeat ?? 0), gridOrigin)
    );
    refs.stampedByClickRef.current = { pitch, beat };
    const velocity = getDefaultNoteVelocity();
    const inserted = insertFrozenNote({
        takeProjections: args.takeProjections,
        ownerClipId: targets.targetClipId,
        beat,
        pitch,
        duration: args.gridSnap,
        velocity,
    });
    if (inserted) {
        // The take writes its row later, under an id of its own, so the held note is known by its cell.
        args.dragPreviewRef.current = {
            noteIds: new Set(),
            beatDelta: 0,
            pitchDelta: 0,
            isHeld: (held) => isStampedCell(held, { pitch, beat }),
        };
        args.setSelectedNoteIds(new Set());
        return;
    }
    const note = addMidiNote(targets.targetClipId, pitch, beat, args.gridSnap, velocity);
    refs.paintNotesRef.current = new Set([note.id]);
    // Held like dragged notes, so they are edged in ink: the set itself, which grows with the paint.
    args.dragPreviewRef.current = { noteIds: refs.paintNotesRef.current, beatDelta: 0, pitchDelta: 0 };
    refs.dragRef.current = createDragState({
        mode: 'paint',
        noteId: null,
        startX: x,
        startY: noteY,
        origBeat: beat,
        origPitch: pitch,
        origDuration: args.gridSnap,
    });
    args.setSelectedNoteIds(new Set());
}

export function handlePaintPointerMove(ctx: PianoRollInteractionContext, drag: DragState, x: number): void {
    const { args, refs, targets } = ctx;
    const floor = resolveInteractionClipFloor(args, targets.targetClipId);
    const gridOrigin = resolveInteractionSongGridOrigin(args, targets.targetClipId);
    const currentBeat = Math.max(
        floor,
        cellStartAtPointer(args.gridSnap, pianoRollXToBeat(x, args.beatWidth, args.originBeat ?? 0), gridOrigin)
    );
    const lowBeat = Math.min(drag.origBeat, currentBeat);
    const highBeat = Math.max(drag.origBeat, currentBeat);
    const startCell = cellStartAtPointer(args.gridSnap, lowBeat, gridOrigin);
    for (let beat = startCell; beat <= highBeat + 1e-9; beat += args.gridSnap) {
        const snappedBeat = Math.max(floor, snapToGrid(args.gridSnap, beat, gridOrigin));
        // Dedupe against the clip being painted into, or a pass back
        // over crossed cells would double-add into the focused clip.
        const exists = targets.targetClipNotes.some(
            (node) => Math.abs(node.startBeat - snappedBeat) < 0.001 && node.pitch === drag.origPitch
        );
        if (exists) {
            continue;
        }
        const inserted = insertFrozenNote({
            takeProjections: args.takeProjections,
            ownerClipId: targets.targetClipId,
            beat: snappedBeat,
            pitch: drag.origPitch,
            duration: args.gridSnap,
            velocity: getDefaultNoteVelocity(),
        });
        if (inserted) {
            continue;
        }
        const note = addMidiNote(
            targets.targetClipId,
            drag.origPitch,
            snappedBeat,
            args.gridSnap,
            getDefaultNoteVelocity()
        );
        refs.paintNotesRef.current.add(note.id);
    }
}

export function handleDrawPointerMove(ctx: PianoRollInteractionContext, drag: DragState, x: number): void {
    const { args, targets } = ctx;
    const gridOrigin = resolveInteractionSongGridOrigin(args, targets.targetClipId);
    const currentBeat = snapToGrid(
        args.gridSnap,
        pianoRollXToBeat(x, args.beatWidth, args.originBeat ?? 0),
        gridOrigin
    );
    args.drawPreviewRef.current = {
        beat: drag.origBeat,
        pitch: drag.origPitch,
        duration: Math.max(args.gridSnap, currentBeat - drag.origBeat),
    };
    args.draw();
}
