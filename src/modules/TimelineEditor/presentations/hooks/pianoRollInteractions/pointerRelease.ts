import { type MouseEvent } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { pushUndoEntry } from '#/modules/Command/useCases';
import {
    addMidiNote,
    batchAddMidiNotes,
    moveMidiNote,
    removeMidiNote,
    removeNotesByIds,
    resizeMidiNote,
    stampChord,
} from '#/modules/MIDI/useCases';
import { clampMidiData7 } from '#/utils/midiData';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { getDefaultNoteVelocity } from '../../helpers/getDefaultNoteVelocity';
import {
    INITIAL_DRAG_STATE,
    type DragState,
    type PianoRollLassoPath,
    getVisiblePitches,
} from '../../helpers/pianoRollConstants';
import { movePianoRollTakeRows } from '../../helpers/pianoRollTakeRowActions';
import { releaseClips, refuseNoteEditOnFrozenTrack } from '../../helpers/refuseNoteEditOnFrozenTrack';
import { selectNotesInLasso, selectNotesInRubberBand } from '../../renderers/pianoRoll/pianoRollGeometry';

import {
    type PianoRollInteractionArgs,
    type PianoRollInteractionContext,
    type PianoRollPendingStamp,
    CLICK_TOLERANCE_PX,
    appendNotesToClip,
    buildNoteOwnershipMaps,
    cloneMidiNote,
    dropStampIfRulerHeldPointer,
    editFrozenNote,
    findBaseGapOwnerForViewId,
    findProjectionForViewId,
    insertFrozenNote,
    pushEditedNoteUndo,
    snapPitchToScale,
    snapshotClipNotes,
} from './interactionModel';

type DragPreview = NonNullable<PianoRollInteractionArgs['dragPreviewRef']['current']>;

function commitPendingChord(ctx: PianoRollInteractionContext, pending: PianoRollPendingStamp): void {
    const { args, refs } = ctx;
    const chord = pending.chord;
    if (!chord) {
        return;
    }
    const { pitch, beat } = pending;
    const created = stampChord(chord.clipId, pitch, beat, chord.duration, getDefaultNoteVelocity(), chord.type);
    if (created.length === 0) {
        return;
    }
    refs.stampedByClickRef.current = { pitch, beat };
    const createdIds = created.map((note) => note.id);
    pushUndoEntry(
        `Stamp ${chord.type} chord`,
        () => removeNotesByIds(chord.clipId, createdIds),
        () => appendNotesToClip(chord.clipId, created)
    );
    args.setSelectedNoteIds(new Set(createdIds));
}

function commitClickStamp(ctx: PianoRollInteractionContext, pending: PianoRollPendingStamp): void {
    const { args, refs, targets } = ctx;
    const inserted = insertFrozenNote({
        takeProjections: args.takeProjections,
        ownerClipId: targets.targetClipId,
        beat: pending.beat,
        pitch: pending.pitch,
        duration: args.gridSnap,
        velocity: getDefaultNoteVelocity(),
    });
    if (!inserted) {
        const note = addMidiNote(
            targets.targetClipId,
            pending.pitch,
            pending.beat,
            args.gridSnap,
            getDefaultNoteVelocity()
        );
        pushUndoEntry(
            'Draw MIDI note',
            () => removeMidiNote(targets.targetClipId, note.id),
            () => appendNotesToClip(targets.targetClipId, [note])
        );
    }
    refs.stampedByClickRef.current = pending;
    args.setSelectedNoteIds(new Set());
}

function releaseRubberBandClick(
    ctx: PianoRollInteractionContext,
    event: MouseEvent<HTMLCanvasElement>,
    pendingStamp: PianoRollPendingStamp | null
): void {
    const { args, targets } = ctx;
    if (pendingStamp?.chord) {
        if (event.type === 'mouseup' && pendingStamp.chord.clipId === targets.targetClipId) {
            commitPendingChord(ctx, pendingStamp);
        }
        return;
    }
    if (pendingStamp) {
        // Click without drag — stamp a note at the click location.
        commitClickStamp(ctx, pendingStamp);
        return;
    }
    if (!event.shiftKey) {
        // Alt-drag (explicit select) with no movement clears selection, matching
        // the previous alt-branch behaviour.
        args.setSelectedNoteIds(new Set());
    }
}

function releaseRubberBand(ctx: PianoRollInteractionContext, event: MouseEvent<HTMLCanvasElement>): void {
    const { args, refs } = ctx;
    const rb = args.rubberBandRef.current;
    const meaningfulDrag = rb !== null && (rb.w > CLICK_TOLERANCE_PX || rb.h > CLICK_TOLERANCE_PX);
    // A release on the ruler may arrive with no move in between.
    dropStampIfRulerHeldPointer(ctx, refs.dragRef.current, event);
    const pendingStamp = refs.pendingStampRef.current;
    if (meaningfulDrag) {
        const visiblePitches = getVisiblePitches(args.scaleType, args.scaleRoot, args.isFolded);
        const hitIds = selectNotesInRubberBand({
            rect: rb,
            beatWidth: args.beatWidth,
            rowHeight: args.rowHeight,
            visiblePitches,
            notes: args.notes,
            clipId: args.clipId,
            openedClipNotes: args.openedClipNotes,
            originBeat: args.originBeat ?? 0,
        });
        if (event.shiftKey) {
            args.setSelectedNoteIds((prev) => new Set([...prev, ...hitIds]));
        } else {
            args.setSelectedNoteIds(hitIds);
        }
    } else {
        releaseRubberBandClick(ctx, event, pendingStamp);
    }
    args.rubberBandRef.current = null;
    refs.pendingStampRef.current = null;
    refs.dragRef.current = { ...INITIAL_DRAG_STATE, mode: 'none' };
    args.draw();
}

function releaseDraw(ctx: PianoRollInteractionContext): void {
    const { args, targets } = ctx;
    const preview = args.drawPreviewRef.current;
    if (preview) {
        const inserted = insertFrozenNote({
            takeProjections: args.takeProjections,
            ownerClipId: targets.targetClipId,
            beat: preview.beat,
            pitch: preview.pitch,
            duration: preview.duration,
            velocity: getDefaultNoteVelocity(),
        });
        if (!inserted) {
            const note = addMidiNote(
                targets.targetClipId,
                preview.pitch,
                preview.beat,
                preview.duration,
                getDefaultNoteVelocity()
            );
            pushUndoEntry(
                'Draw MIDI note',
                () => removeMidiNote(targets.targetClipId, note.id),
                () => appendNotesToClip(targets.targetClipId, [note])
            );
        }
    }
    args.drawPreviewRef.current = null;
    args.draw();
}

type DuplicateTarget = { clipId: string; notes: ReturnType<typeof snapshotClipNotes> };

function resolveDuplicateOriginal(ctx: PianoRollInteractionContext, id: string): MidiNote | undefined {
    const { args } = ctx;
    return (
        findProjectionForViewId(args.takeProjections, id)?.ownersByViewId.get(id)?.row ??
        findBaseGapOwnerForViewId(args.takeProjections, id)?.row
    );
}

function collectDuplicateTargets(
    ctx: PianoRollInteractionContext,
    noteClipId: string,
    preview: DragPreview & object
): Map<string, MidiNote[]> {
    const { args } = ctx;
    const originBeat = args.originBeat ?? 0;
    const { noteToClip, allNotesMap } = buildNoteOwnershipMaps(args.notes, args.clipId, args.openedClipNotes);
    const byClip = new Map<string, MidiNote[]>();
    const duplicatedRows = new Set<string>();
    for (const id of preview.noteIds) {
        const node = allNotesMap.get(id);
        if (!node) {
            continue;
        }
        const cid = noteToClip.get(id) ?? noteClipId;
        const original = resolveDuplicateOriginal(ctx, id);
        const key = JSON.stringify([cid, original?.id ?? id]);
        if (duplicatedRows.has(key)) {
            continue;
        }
        duplicatedRows.add(key);
        const inserted = insertFrozenNote({
            takeProjections: args.takeProjections,
            ownerClipId: cid,
            beat: Math.max(originBeat, node.startBeat + preview.beatDelta),
            pitch: clampMidiData7(node.pitch + preview.pitchDelta),
            duration: node.duration,
            velocity: node.velocity,
            copiedNote: node,
        });
        if (inserted) {
            continue;
        }
        const existing = byClip.get(cid) ?? [];
        existing.push(node);
        byClip.set(cid, existing);
    }
    return byClip;
}

function commitDuplicateDrag(
    ctx: PianoRollInteractionContext,
    noteClipId: string,
    preview: DragPreview & object
): void {
    const { args } = ctx;
    const originBeat = args.originBeat ?? 0;
    const byClip = collectDuplicateTargets(ctx, noteClipId, preview);
    const allCopyIds: string[] = [];
    const copyByClip: DuplicateTarget[] = [];
    for (const [cid, srcNotes] of byClip) {
        const copies = batchAddMidiNotes(
            cid,
            srcNotes.map((node) => ({
                ...node,
                id: undefined,
                pitch: clampMidiData7(node.pitch + preview.pitchDelta),
                startBeat: Math.max(originBeat, node.startBeat + preview.beatDelta),
            }))
        );
        allCopyIds.push(...copies.map((context) => context.id));
        copyByClip.push({ clipId: cid, notes: copies });
    }
    if (copyByClip.length > 0) {
        pushUndoEntry(
            `Duplicate ${allCopyIds.length} note${allCopyIds.length > 1 ? 's' : ''}`,
            () => {
                for (const entry of copyByClip) {
                    removeNotesByIds(
                        entry.clipId,
                        entry.notes.map((node) => node.id)
                    );
                }
            },
            () => {
                for (const entry of copyByClip) {
                    appendNotesToClip(entry.clipId, entry.notes);
                }
            }
        );
    }
    args.setSelectedNoteIds(new Set(allCopyIds));
}

type NotePosition = {
    viewId: string;
    id: string;
    clipId: string;
    beat: number;
    displayBeat: number;
    pitch: number;
};

type MovePositions = {
    original: NotePosition[];
    moved: NotePosition[];
    allNotesMap: Map<string, MidiNote>;
};

function collectMovePositions(
    ctx: PianoRollInteractionContext,
    noteClipId: string,
    preview: DragPreview & object
): MovePositions {
    const { args } = ctx;
    const originBeat = args.originBeat ?? 0;
    const { noteToClip, allNotesMap } = buildNoteOwnershipMaps(args.notes, args.clipId, args.openedClipNotes);
    const original: NotePosition[] = Array.from(preview.noteIds).map((id) => {
        const node = allNotesMap.get(id);
        const baseOwner = findBaseGapOwnerForViewId(args.takeProjections, id);
        return {
            viewId: id,
            id: baseOwner?.row.id ?? id,
            clipId: noteToClip.get(id) ?? noteClipId,
            beat: baseOwner?.row.startBeat ?? node?.startBeat ?? 0,
            displayBeat: node?.startBeat ?? 0,
            pitch: node?.pitch ?? 0,
        };
    });
    const moved = original.map((param) => ({
        viewId: param.viewId,
        id: param.id,
        clipId: param.clipId,
        beat: Math.max(originBeat, param.beat + preview.beatDelta),
        displayBeat: Math.max(originBeat, param.displayBeat + preview.beatDelta),
        // R-A12: snap final pitch to scale when constrain is active
        pitch: snapPitchToScale(clampMidiData7(param.pitch + preview.pitchDelta), args),
    }));
    return { original, moved, allNotesMap };
}

function commitBaseMoves(positions: MovePositions): void {
    const { original, moved } = positions;
    const editedBaseRows = new Set<string>();
    const basePositions: NotePosition[] = [];
    for (const param of moved) {
        const key = JSON.stringify([param.clipId, param.id]);
        if (editedBaseRows.has(key)) {
            continue;
        }
        editedBaseRows.add(key);
        moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
        basePositions.push(param);
    }
    if (basePositions.length === 0) {
        return;
    }
    pushUndoEntry(
        `Move ${basePositions.length} note${basePositions.length > 1 ? 's' : ''}`,
        () => {
            for (const param of original.filter((entry) => basePositions.some((base) => base.id === entry.id))) {
                moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
            }
        },
        () => {
            for (const param of basePositions) {
                moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
            }
        }
    );
}

function commitMoveDrag(ctx: PianoRollInteractionContext, noteClipId: string, preview: DragPreview & object): void {
    const { args } = ctx;
    const positions = collectMovePositions(ctx, noteClipId, preview);
    if (positions.moved.some((param) => findProjectionForViewId(args.takeProjections, param.viewId))) {
        const frozenPositions = positions.moved.map((param) => ({
            ...param,
            owner: findProjectionForViewId(args.takeProjections, param.viewId)?.ownersByViewId.get(param.viewId),
            row:
                findBaseGapOwnerForViewId(args.takeProjections, param.viewId)?.row ??
                positions.allNotesMap.get(param.viewId),
        }));
        void movePianoRollTakeRows(frozenPositions).catch((error) =>
            logger.warn('Could not move selected MIDI take rows', error)
        );
        return;
    }
    commitBaseMoves(positions);
}

function findDragNote(ctx: PianoRollInteractionContext, noteClipId: string, noteId: string): MidiNote | undefined {
    const { args } = ctx;
    return (
        args.notes.find((node) => node.id === noteId) ??
        args.openedClipNotes?.[noteClipId]?.find((node) => node.id === noteId)
    );
}

type ResizeLeftInput = {
    noteClipId: string;
    noteId: string;
    origBeat: number;
    origDuration: number;
    override: { beat: number; duration: number };
};

function commitResizeLeftDrag(ctx: PianoRollInteractionContext, input: ResizeLeftInput): void {
    const { args } = ctx;
    const { noteId, noteClipId, origBeat, origDuration, override } = input;
    const note = findDragNote(ctx, noteClipId, noteId);
    if (!note || (override.beat === origBeat && override.duration === origDuration)) {
        return;
    }
    if (editFrozenNote(args.takeProjections, noteId, { startBeat: override.beat, duration: override.duration })) {
        return;
    }
    const baseOwner = findBaseGapOwnerForViewId(args.takeProjections, noteId);
    const storedId = baseOwner?.row.id ?? noteId;
    let startBeat = override.beat;
    let duration = override.duration;
    if (baseOwner) {
        startBeat = baseOwner.row.startBeat + override.beat - baseOwner.displayedStartBeat;
        duration = baseOwner.row.duration + override.duration - baseOwner.displayedDuration;
    }
    const snapshotBefore = snapshotClipNotes(noteClipId);
    resizeMidiNote(noteClipId, storedId, startBeat, duration);
    const snapshotAfter = snapshotClipNotes(noteClipId);
    pushEditedNoteUndo({
        label: 'Resize MIDI note',
        clipId: noteClipId,
        before: snapshotBefore,
        after: snapshotAfter,
        editedIds: [storedId],
    });
}

type ResizeRightInput = {
    noteClipId: string;
    noteId: string;
    origDuration: number;
    newDuration: number;
};

function commitResizeRightDrag(ctx: PianoRollInteractionContext, input: ResizeRightInput): void {
    const { args } = ctx;
    const { noteId, noteClipId, origDuration, newDuration } = input;
    const note = findDragNote(ctx, noteClipId, noteId);
    if (!note || newDuration === origDuration) {
        return;
    }
    if (editFrozenNote(args.takeProjections, noteId, { duration: newDuration })) {
        return;
    }
    const baseOwner = findBaseGapOwnerForViewId(args.takeProjections, noteId);
    const storedId = baseOwner?.row.id ?? noteId;
    let duration = newDuration;
    if (baseOwner) {
        duration = baseOwner.row.duration + newDuration - baseOwner.displayedDuration;
    }
    const snapshotBefore = snapshotClipNotes(noteClipId);
    resizeMidiNote(noteClipId, storedId, undefined, duration);
    const snapshotAfter = snapshotClipNotes(noteClipId);
    pushEditedNoteUndo({
        label: 'Resize MIDI note',
        clipId: noteClipId,
        before: snapshotBefore,
        after: snapshotAfter,
        editedIds: [storedId],
    });
}

function releaseDuplicateDrag(ctx: PianoRollInteractionContext, noteClipId: string, preview: DragPreview | null): void {
    if (!preview || (preview.beatDelta === 0 && preview.pitchDelta === 0)) {
        return;
    }
    commitDuplicateDrag(ctx, noteClipId, preview);
}

function releaseMoveDrag(ctx: PianoRollInteractionContext, noteClipId: string, preview: DragPreview | null): void {
    if (!preview || (preview.beatDelta === 0 && preview.pitchDelta === 0)) {
        return;
    }
    commitMoveDrag(ctx, noteClipId, preview);
}

type ResizeLeftReleaseInput = {
    ctx: PianoRollInteractionContext;
    noteClipId: string;
    noteId: string;
    origBeat: number;
    origDuration: number;
    preview: DragPreview | null;
};

function releaseResizeLeftDrag(input: ResizeLeftReleaseInput): void {
    const override = input.preview?.beatOverride?.get(input.noteId);
    if (!override) {
        return;
    }
    commitResizeLeftDrag(input.ctx, {
        noteClipId: input.noteClipId,
        noteId: input.noteId,
        origBeat: input.origBeat,
        origDuration: input.origDuration,
        override,
    });
}

type ResizeRightReleaseInput = {
    ctx: PianoRollInteractionContext;
    noteClipId: string;
    noteId: string;
    origDuration: number;
    preview: DragPreview | null;
};

function releaseResizeRightDrag(input: ResizeRightReleaseInput): void {
    const newDuration = input.preview?.durationOverride?.get(input.noteId);
    if (newDuration === undefined) {
        return;
    }
    commitResizeRightDrag(input.ctx, {
        noteClipId: input.noteClipId,
        noteId: input.noteId,
        origDuration: input.origDuration,
        newDuration,
    });
}

function releaseNoteDrag(ctx: PianoRollInteractionContext, drag: DragState, noteId: string): void {
    const noteClipId = drag.ownerClipId ?? ctx.args.clipId;
    const preview = ctx.args.dragPreviewRef.current;
    if (drag.mode === 'duplicate') {
        releaseDuplicateDrag(ctx, noteClipId, preview);
        return;
    }
    if (drag.mode === 'move') {
        releaseMoveDrag(ctx, noteClipId, preview);
        return;
    }
    if (drag.mode === 'resize-left') {
        releaseResizeLeftDrag({
            ctx,
            noteClipId,
            noteId,
            origBeat: drag.origBeat,
            origDuration: drag.origDuration,
            preview,
        });
        return;
    }
    if (drag.mode === 'resize-right') {
        releaseResizeRightDrag({
            ctx,
            noteClipId,
            noteId,
            origDuration: drag.origDuration,
            preview,
        });
    }
}

function releaseLasso(ctx: PianoRollInteractionContext, path: PianoRollLassoPath | null): void {
    if (!path || path.length < 3) {
        return;
    }
    const { args } = ctx;
    const visiblePitches = getVisiblePitches(args.scaleType, args.scaleRoot, args.isFolded);
    const enclosed = selectNotesInLasso({
        path,
        beatWidth: args.beatWidth,
        rowHeight: args.rowHeight,
        visiblePitches,
        notes: args.notes,
        clipId: args.clipId,
        openedClipNotes: args.openedClipNotes,
        originBeat: args.originBeat ?? 0,
    });
    args.setSelectedNoteIds(enclosed);
}

function releasePaint(ctx: PianoRollInteractionContext): void {
    const { refs, targets } = ctx;
    const paintedIds = [...refs.paintNotesRef.current];
    if (paintedIds.length > 0) {
        // The painted notes live in the target clip, so the undo
        // snapshot must be read from — and retracted in — that clip.
        const paintedNotes = targets.targetClipNotes
            .filter((node) => refs.paintNotesRef.current.has(node.id))
            .map(cloneMidiNote);
        pushUndoEntry(
            `Paint ${paintedIds.length} note${paintedIds.length > 1 ? 's' : ''}`,
            () => {
                for (const id of paintedIds) {
                    removeMidiNote(targets.targetClipId, id);
                }
            },
            () => {
                appendNotesToClip(targets.targetClipId, paintedNotes);
            }
        );
    }
    refs.paintNotesRef.current = new Set();
}

function releaseFrozenGesture(ctx: PianoRollInteractionContext): void {
    const { args, refs } = ctx;
    args.dragPreviewRef.current = null;
    refs.pendingStampRef.current = null;
    args.rubberBandRef.current = null;
    refs.dragRef.current = { ...INITIAL_DRAG_STATE, mode: 'none' };
    args.draw();
}

export function handlePianoRollMouseUp(ctx: PianoRollInteractionContext, event: MouseEvent<HTMLCanvasElement>): void {
    const { args, refs, targets } = ctx;
    const drag = refs.dragRef.current;
    // Paint's undo is owned by mouseup; other non-primary releases must not commit.
    if (event.button !== 0 && drag.mode !== 'paint') {
        return;
    }
    if (refs.auditionRef.current) {
        refs.auditionRef.current();
        refs.auditionRef.current = null;
    }

    const writtenClips = releaseClips(
        drag,
        {
            dragPreviewRef: args.dragPreviewRef,
            pendingStampRef: refs.pendingStampRef,
            rubberBandRef: args.rubberBandRef,
        },
        targets.owners
    );
    if (refuseNoteEditOnFrozenTrack(writtenClips)) {
        releaseFrozenGesture(ctx);
        return;
    }

    if (drag.mode === 'rubber-band') {
        releaseRubberBand(ctx, event);
        return;
    }

    if (drag.mode === 'draw') {
        releaseDraw(ctx);
    } else if (drag.mode !== 'none' && drag.noteId) {
        releaseNoteDrag(ctx, drag, drag.noteId);
    }
    args.dragPreviewRef.current = null;
    args.drawPreviewRef.current = null;

    const path = args.lassoPathRef.current;
    if (refs.cancelLasso()) {
        releaseLasso(ctx, path);
        return;
    }

    if (drag.mode === 'paint') {
        releasePaint(ctx);
    }

    refs.dragRef.current = { ...INITIAL_DRAG_STATE, mode: 'none' };
}
