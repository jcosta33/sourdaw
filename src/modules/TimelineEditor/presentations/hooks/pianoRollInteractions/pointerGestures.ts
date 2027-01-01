import { type MouseEvent } from 'react';

import { playAuditionNote } from '#/modules/AudioEngine/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { addMidiNote, removeMidiNote } from '#/modules/MIDI/useCases';

import { pianoRollXToBeat } from '../../helpers/audibleNoteWindow';
import { getDefaultNoteVelocity } from '../../helpers/getDefaultNoteVelocity';
import {
    type DragState,
    getPianoRollRowAtY,
    getPianoRollRowTop,
    getVisiblePitches,
} from '../../helpers/pianoRollConstants';
import { abandonArmedPrimaryGesture, ensurePrimaryPointerGesture } from '../../helpers/pianoRollGestureAbort';
import { refuseNoteEditOnFrozenTrack } from '../../helpers/refuseNoteEditOnFrozenTrack';
import { type PianoRollNoteHit, hitTestPianoRollNotes } from '../../renderers/pianoRoll/pianoRollGeometry';

import {
    type PianoRollInteractionContext,
    appendNotesToClip,
    cellStartAtPointer,
    dropStampIfRulerHeldPointer,
    editFrozenNote,
    insertFrozenNote,
    isStampedCell,
    pushMembershipUndo,
    resolveInteractionClipFloor,
    resolveTrackIdForClip,
    snapPitchToScale,
    snapToGrid,
    snapshotClipNotes,
    storedNoteId,
    toContentX,
} from './interactionModel';
import { isUnderRuler, pointDraggedRow, resolvePointed } from './pointedRow';
import { handlePianoRollMouseUp } from './pointerRelease';
import { clearHoverAudition, updateHoverNotePreview } from './usePianoRollInteractionLifecycle';

type DragInit = Omit<DragState, '_prevDeltaBeat' | '_prevDeltaPitch'>;

function createDragState(init: DragInit): DragState {
    return { ...init, _prevDeltaBeat: 0, _prevDeltaPitch: 0 };
}

function gestureAbortInputs(ctx: PianoRollInteractionContext) {
    return {
        dragRef: ctx.refs.dragRef,
        pendingStampRef: ctx.refs.pendingStampRef,
        rubberBandRef: ctx.args.rubberBandRef,
        dragPreviewRef: ctx.args.dragPreviewRef,
        drawPreviewRef: ctx.args.drawPreviewRef,
        auditionRef: ctx.refs.auditionRef,
        draw: ctx.args.draw,
    };
}

function hitTestAt(ctx: PianoRollInteractionContext, x: number, y: number): PianoRollNoteHit | null {
    const { args } = ctx;
    return hitTestPianoRollNotes({
        x,
        y,
        beatWidth: args.beatWidth,
        rowHeight: args.rowHeight,
        scaleType: args.scaleType,
        scaleRoot: args.scaleRoot,
        isFolded: args.isFolded,
        notes: args.notes,
        clipId: args.clipId,
        openedClipNotes: args.openedClipNotes,
        originBeat: args.originBeat ?? 0,
    });
}

type NoteHitInput = {
    event: MouseEvent<HTMLCanvasElement>;
    hit: PianoRollNoteHit;
    x: number;
    noteY: number;
    primaryPress: boolean;
};

function handleNoteHitMouseDown(ctx: PianoRollInteractionContext, input: NoteHitInput): void {
    const { args, refs } = ctx;
    const { event, hit, x, noteY, primaryPress } = input;
    if (event.shiftKey) {
        args.setSelectedNoteIds((prev) => {
            const next = new Set(prev);
            if (next.has(hit.note.id)) {
                next.delete(hit.note.id);
            } else {
                next.add(hit.note.id);
            }
            return next;
        });
        return;
    }
    if (!args.selectedNoteIds.has(hit.note.id)) {
        args.setSelectedNoteIds(new Set([hit.note.id]));
    }
    if (!primaryPress) {
        return;
    }
    const base = {
        noteId: hit.note.id,
        ownerClipId: hit.ownerClipId,
        startX: x,
        startY: noteY,
        origBeat: hit.note.startBeat,
        origPitch: hit.note.pitch,
        origDuration: hit.note.duration,
    };
    if (hit.edge === 'left' || hit.edge === 'right') {
        const mode = hit.edge === 'left' ? 'resize-left' : 'resize-right';
        refs.dragRef.current = createDragState({ ...base, mode });
        return;
    }
    const auditionTrackId = resolveTrackIdForClip(hit.ownerClipId, args.trackId);
    refs.auditionRef.current = playAuditionNote(auditionTrackId, hit.note.pitch, hit.note.velocity);
    refs.dragRef.current = createDragState({ ...base, mode: event.altKey ? 'duplicate' : 'move' });
}

function beginAltRubberBandGesture(
    ctx: PianoRollInteractionContext,
    x: number,
    noteY: number,
    shiftKey: boolean
): void {
    const { args, refs } = ctx;
    if (!shiftKey) {
        args.setSelectedNoteIds(new Set());
    }
    args.rubberBandRef.current = { x, y: noteY, w: 0, h: 0 };
    refs.dragRef.current = createDragState({
        mode: 'rubber-band',
        noteId: null,
        startX: x,
        startY: noteY,
        origBeat: 0,
        origPitch: 0,
        origDuration: 0,
    });
    // Alt-drag is the explicit select-only gesture; never stamp on release.
    refs.pendingStampRef.current = null;
}

function beginLassoGesture(ctx: PianoRollInteractionContext, x: number, noteY: number): void {
    const { args, refs } = ctx;
    args.lassoPathRef.current = [{ x, y: noteY }];
    refs.pendingStampRef.current = null;
    args.setSelectedNoteIds(new Set());
    refs.dragRef.current = createDragState({
        mode: 'lasso',
        noteId: null,
        startX: x,
        startY: noteY,
        origBeat: 0,
        origPitch: 0,
        origDuration: 0,
    });
}

function insertStepInputNote(ctx: PianoRollInteractionContext, pitch: number): void {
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

function beginPaintNoteGesture(ctx: PianoRollInteractionContext, x: number, pitch: number, noteY: number): void {
    const { args, refs, targets } = ctx;
    const floor = resolveInteractionClipFloor(args, targets.targetClipId);
    const beat = Math.max(
        floor,
        cellStartAtPointer(args.gridSnap, pianoRollXToBeat(x, args.beatWidth, args.originBeat ?? 0))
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

function preparePendingStamp(ctx: PianoRollInteractionContext, pitch: number, beat: number): void {
    const { args, refs, targets } = ctx;
    refs.pendingStampRef.current = { pitch, beat };
    const auditionTrackId = resolveTrackIdForClip(targets.targetClipId, args.trackId);
    refs.auditionRef.current = playAuditionNote(auditionTrackId, pitch, getDefaultNoteVelocity());
}

function beginDefaultGridGesture(ctx: PianoRollInteractionContext, x: number, pitch: number, noteY: number): void {
    const { args, refs, targets } = ctx;
    const floor = resolveInteractionClipFloor(args, targets.targetClipId);
    const beat = Math.max(
        floor,
        cellStartAtPointer(args.gridSnap, pianoRollXToBeat(x, args.beatWidth, args.originBeat ?? 0))
    );
    if (args.chordMode) {
        refs.pendingStampRef.current = {
            pitch,
            beat,
            chord: { type: args.chordType, clipId: targets.targetClipId, duration: args.gridSnap },
        };
    } else {
        preparePendingStamp(ctx, pitch, beat);
    }
    // Default empty-area drag is a rubber-band selection. If the user clicks
    // without dragging (mouse-up without passing the movement threshold), the
    // stashed `pendingStampRef` tells `handleMouseUp` to stamp a note at this
    // grid cell — single-click-creates-a-note affordance preserved.
    args.rubberBandRef.current = { x, y: noteY, w: 0, h: 0 };
    refs.dragRef.current = createDragState({
        mode: 'rubber-band',
        noteId: null,
        startX: x,
        startY: noteY,
        origBeat: beat,
        origPitch: pitch,
        origDuration: args.gridSnap,
    });
}

type EmptyGridInput = {
    event: MouseEvent<HTMLCanvasElement>;
    x: number;
    noteY: number;
    rawY: number;
};

function beginGridGesture(ctx: PianoRollInteractionContext, input: EmptyGridInput): void {
    const { args } = ctx;
    const visiblePitches = getVisiblePitches(args.scaleType, args.scaleRoot, args.isFolded);
    const row = getPianoRollRowAtY(input.rawY, visiblePitches.length, args.rowHeight);
    if (row === null) {
        return;
    }
    const rowPitch = visiblePitches[row];
    if (rowPitch === undefined) {
        return;
    }
    const pitch = snapPitchToScale(rowPitch, args);
    if (pitch < 0 || pitch >= 128) {
        return;
    }
    if (
        (args.stepInput || (args.paintMode && !args.chordMode)) &&
        refuseNoteEditOnFrozenTrack([ctx.targets.targetClipId])
    ) {
        return;
    }
    if (args.stepInput) {
        insertStepInputNote(ctx, pitch);
        return;
    }
    if (args.paintMode && !args.chordMode) {
        beginPaintNoteGesture(ctx, input.x, pitch, input.noteY);
        return;
    }
    beginDefaultGridGesture(ctx, input.x, pitch, input.noteY);
}

function handleEmptyGridMouseDown(ctx: PianoRollInteractionContext, input: EmptyGridInput): void {
    if (input.event.altKey) {
        beginAltRubberBandGesture(ctx, input.x, input.noteY, input.event.shiftKey);
        return;
    }
    if (ctx.args.lassoMode) {
        beginLassoGesture(ctx, input.x, input.noteY);
        return;
    }
    beginGridGesture(ctx, input);
}

export function handlePianoRollMouseDown(ctx: PianoRollInteractionContext, event: MouseEvent<HTMLCanvasElement>): void {
    const { args, refs } = ctx;
    if (refs.dragRef.current.mode === 'lasso') {
        return;
    }
    // R-A13: cancel hover preview timer on mousedown
    clearHoverAudition(refs);
    if (event.detail < 2) {
        refs.stampedByClickRef.current = null;
    }
    const canvas = args.canvasRef.current;
    if (!canvas) {
        return;
    }
    const primaryPress = ensurePrimaryPointerGesture(event, gestureAbortInputs(ctx));
    const rect = canvas.getBoundingClientRect();
    const x = toContentX(args.scrollRef, event.clientX, rect);
    const rawY = event.clientY - rect.top;
    if (isUnderRuler(ctx, rawY)) {
        return;
    }
    const noteY = rawY - getPianoRollRowTop(0);
    const hit = hitTestAt(ctx, x, noteY);
    if (hit) {
        handleNoteHitMouseDown(ctx, { event, hit, x, noteY, primaryPress });
        return;
    }
    if (!primaryPress) {
        return;
    }
    handleEmptyGridMouseDown(ctx, { event, x, noteY, rawY });
}

function handleIdlePointerMove(ctx: PianoRollInteractionContext, event: MouseEvent<HTMLCanvasElement>): void {
    const { args, refs } = ctx;
    const canvas = args.canvasRef.current;
    if (!canvas) {
        return;
    }
    const rect = canvas.getBoundingClientRect();
    const hx = toContentX(args.scrollRef, event.clientX, rect);
    const rawY = event.clientY - rect.top;
    if (!isUnderRuler(ctx, rawY)) {
        const hit = hitTestAt(ctx, hx, rawY - getPianoRollRowTop(0));
        args.pointed.set(resolvePointed(ctx, rawY, hit));
        let cursor = 'crosshair';
        if (hit) {
            cursor = hit.edge === 'body' ? 'grab' : 'ew-resize';
        }
        ctx.setHoverCursor(cursor);
        updateHoverNotePreview({
            notePreviewEnabled: args.notePreviewEnabled,
            hit,
            trackId: args.trackId,
            refs,
        });
        return;
    }
    args.pointed.set(null);
    ctx.setHoverCursor('crosshair');
    clearHoverAudition(refs);
}

function handlePaintPointerMove(ctx: PianoRollInteractionContext, drag: DragState, x: number): void {
    const { args, refs, targets } = ctx;
    const floor = resolveInteractionClipFloor(args, targets.targetClipId);
    const currentBeat = Math.max(
        floor,
        cellStartAtPointer(args.gridSnap, pianoRollXToBeat(x, args.beatWidth, args.originBeat ?? 0))
    );
    const lowBeat = Math.min(drag.origBeat, currentBeat);
    const highBeat = Math.max(drag.origBeat, currentBeat);
    for (let beat = lowBeat; beat <= highBeat; beat += args.gridSnap) {
        const snappedBeat = snapToGrid(args.gridSnap, beat);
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

function handleDrawPointerMove(ctx: PianoRollInteractionContext, drag: DragState, x: number): void {
    const { args } = ctx;
    const currentBeat = snapToGrid(args.gridSnap, pianoRollXToBeat(x, args.beatWidth, args.originBeat ?? 0));
    args.drawPreviewRef.current = {
        beat: drag.origBeat,
        pitch: drag.origPitch,
        duration: Math.max(args.gridSnap, currentBeat - drag.origBeat),
    };
    args.draw();
}

function handleMovePointerMove(
    ctx: PianoRollInteractionContext,
    drag: DragState,
    noteId: string,
    pointer: { x: number; noteY: number }
): void {
    const { args, refs } = ctx;
    const { x, noteY } = pointer;
    const visiblePitches = getVisiblePitches(args.scaleType, args.scaleRoot, args.isFolded);
    const deltaBeat = snapToGrid(args.gridSnap, (x - drag.startX) / args.beatWidth);
    const deltaRow = Math.round((noteY - drag.startY) / args.rowHeight);
    const anchorOrigRow = visiblePitches.indexOf(drag.origPitch);
    let targetPitch = drag.origPitch;
    if (anchorOrigRow !== -1) {
        // Half-row rounding alone could still carry the note one row up, under the ruler. A note already
        // there, grabbed by its bottom edge, keeps its own row.
        const firstShownRow = Math.floor((args.scrollRef.current?.scrollTop ?? 0) / args.rowHeight);
        const topRow = Math.min(firstShownRow, anchorOrigRow);
        const anchorNewRow = Math.max(topRow, Math.min(visiblePitches.length - 1, anchorOrigRow + deltaRow));
        const nextPitch = visiblePitches[anchorNewRow];
        if (nextPitch !== undefined) {
            targetPitch = nextPitch;
        }
    }
    const deltaPitch = targetPitch - drag.origPitch;
    let idsToMove: Set<string>;
    if (args.selectedNoteIds.size > 0 && args.selectedNoteIds.has(noteId)) {
        idsToMove = args.selectedNoteIds;
    } else {
        idsToMove = new Set([noteId]);
    }
    // Update ephemeral drag preview ref and redraw canvas directly —
    // no midiStore mutation during drag (eliminates 60Hz CRDT writes + React re-renders)
    args.dragPreviewRef.current = {
        noteIds: idsToMove,
        beatDelta: deltaBeat,
        pitchDelta: deltaPitch,
        isDuplicate: drag.mode === 'duplicate',
    };
    refs.dragRef.current._prevDeltaBeat = deltaBeat;
    refs.dragRef.current._prevDeltaPitch = deltaPitch;
    args.draw();
}

function handleResizeLeftPointerMove(
    ctx: PianoRollInteractionContext,
    drag: DragState,
    noteId: string,
    x: number
): void {
    const { args } = ctx;
    const floor = resolveInteractionClipFloor(args, drag.ownerClipId ?? args.clipId);
    const deltaBeat = snapToGrid(args.gridSnap, (x - drag.startX) / args.beatWidth);
    const minimumDuration = Math.min(args.gridSnap, drag.origDuration);
    const latestStart = drag.origBeat + (drag.origDuration - minimumDuration);
    const clampedBeat = Math.min(Math.max(floor, drag.origBeat + deltaBeat), latestStart);
    const duration = drag.origDuration + (drag.origBeat - clampedBeat);
    const beatOverride = new Map([[noteId, { beat: clampedBeat, duration }]]);
    args.dragPreviewRef.current = {
        noteIds: new Set([noteId]),
        beatDelta: 0,
        pitchDelta: 0,
        beatOverride,
    };
    args.draw();
}

function handleResizeRightPointerMove(
    ctx: PianoRollInteractionContext,
    drag: DragState,
    noteId: string,
    x: number
): void {
    const { args } = ctx;
    const deltaBeat = snapToGrid(args.gridSnap, (x - drag.startX) / args.beatWidth);
    const newDuration = Math.max(Math.min(args.gridSnap, drag.origDuration), drag.origDuration + deltaBeat);
    const durationOverride = new Map([[noteId, newDuration]]);
    args.dragPreviewRef.current = {
        noteIds: new Set([noteId]),
        beatDelta: 0,
        pitchDelta: 0,
        durationOverride,
    };
    args.draw();
}

function handleNoteDragPointerMove(ctx: PianoRollInteractionContext, drag: DragState, x: number, noteY: number): void {
    const noteId = drag.noteId;
    if (!noteId) {
        return;
    }
    if (drag.mode === 'move' || drag.mode === 'duplicate') {
        handleMovePointerMove(ctx, drag, noteId, { x, noteY });
        return;
    }
    if (drag.mode === 'resize-left') {
        handleResizeLeftPointerMove(ctx, drag, noteId, x);
        return;
    }
    if (drag.mode === 'resize-right') {
        handleResizeRightPointerMove(ctx, drag, noteId, x);
    }
}

function handleActiveDragPointerMove(
    ctx: PianoRollInteractionContext,
    drag: DragState,
    event: MouseEvent<HTMLCanvasElement>
): void {
    const canvas = ctx.args.canvasRef.current;
    if (!canvas) {
        return;
    }
    const rect = canvas.getBoundingClientRect();
    const x = toContentX(ctx.args.scrollRef, event.clientX, rect);
    const firstShownY = ctx.args.scrollRef.current?.scrollTop ?? 0;
    const noteY = Math.max(firstShownY, event.clientY - rect.top - getPianoRollRowTop(0));
    pointDraggedRow(ctx, noteY + getPianoRollRowTop(0), drag.noteId);

    if (drag.mode === 'rubber-band') {
        dropStampIfRulerHeldPointer(ctx, drag, event);
        ctx.args.rubberBandRef.current = {
            x: Math.min(drag.startX, x),
            y: Math.min(drag.startY, noteY),
            w: Math.abs(x - drag.startX),
            h: Math.abs(noteY - drag.startY),
        };
        ctx.args.draw();
        return;
    }
    if (drag.mode === 'lasso') {
        ctx.args.lassoPathRef.current?.push({ x, y: noteY });
        return;
    }
    if (drag.mode === 'paint') {
        handlePaintPointerMove(ctx, drag, x);
        return;
    }
    if (drag.mode === 'draw') {
        handleDrawPointerMove(ctx, drag, x);
        return;
    }
    handleNoteDragPointerMove(ctx, drag, x, noteY);
}

export function handlePianoRollMouseMove(ctx: PianoRollInteractionContext, event: MouseEvent<HTMLCanvasElement>): void {
    const drag = ctx.refs.dragRef.current;
    if (drag.mode === 'none') {
        handleIdlePointerMove(ctx, event);
        return;
    }
    handleActiveDragPointerMove(ctx, drag, event);
}

export function handlePianoRollDoubleClick(
    ctx: PianoRollInteractionContext,
    event: MouseEvent<HTMLCanvasElement>
): void {
    const { args, refs } = ctx;
    const canvas = args.canvasRef.current;
    if (!canvas) {
        return;
    }
    const rect = canvas.getBoundingClientRect();
    const x = toContentX(args.scrollRef, event.clientX, rect);
    const rawY = event.clientY - rect.top;
    if (isUnderRuler(ctx, rawY)) {
        return;
    }
    const hit = hitTestAt(ctx, x, rawY - getPianoRollRowTop(0));
    if (!hit) {
        return;
    }
    const stamped = refs.stampedByClickRef.current;
    refs.stampedByClickRef.current = null;
    if ((stamped && isStampedCell(hit.note, stamped)) || refuseNoteEditOnFrozenTrack([hit.ownerClipId])) {
        return;
    }
    if (editFrozenNote(args.takeProjections, hit.note.id, null)) {
        return;
    }
    const ownerClipId = hit.ownerClipId;
    const notesBefore = snapshotClipNotes(ownerClipId);
    const storedId = storedNoteId(args.takeProjections, hit.note.id);
    removeMidiNote(ownerClipId, storedId);
    const notesAfter = snapshotClipNotes(ownerClipId);
    pushMembershipUndo('Delete MIDI note', [{ clipId: ownerClipId, before: notesBefore, after: notesAfter }]);
}

export function handlePianoRollContextMenu(
    ctx: PianoRollInteractionContext,
    event: MouseEvent<HTMLCanvasElement>
): void {
    const { args, refs } = ctx;
    event.preventDefault();
    refs.cancelLasso();
    abandonArmedPrimaryGesture(gestureAbortInputs(ctx));
    const canvas = args.canvasRef.current;
    if (!canvas) {
        return;
    }
    const rect = canvas.getBoundingClientRect();
    // Menu position is viewport space (it is a fixed overlay); the beat it
    // acts on is content space.
    ctx.setCtxMenu({
        x: event.clientX,
        y: event.clientY,
        beat: pianoRollXToBeat(toContentX(args.scrollRef, event.clientX, rect), args.beatWidth, args.originBeat ?? 0),
    });
}

export function handlePianoRollMouseLeave(
    ctx: PianoRollInteractionContext,
    event: MouseEvent<HTMLCanvasElement>
): void {
    ctx.args.pointed.set(null);
    if (!ctx.refs.cancelLasso()) {
        handlePianoRollMouseUp(ctx, event);
    }
}
