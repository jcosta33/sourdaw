import { type KeyboardEvent } from 'react';

import { pushUndoEntry } from '#/modules/Command/useCases';
import {
    batchAddMidiNotes,
    joinNotes,
    legatoNotes,
    moveMidiNote,
    removeMidiNote,
    removeNotesByIds,
    splitNoteAtBeat,
} from '#/modules/MIDI/useCases';
import { clampMidiData7 } from '#/utils/midiData';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { readClipPlayheadBeat } from '../../helpers/clipPlayheadBeat';
import { keyClips, refuseNoteEditOnFrozenTrack } from '../../helpers/refuseNoteEditOnFrozenTrack';

import {
    type PianoRollInteractionContext,
    appendNotesToClip,
    cloneMidiNote,
    editFrozenNote,
    findBaseGapOwnerForViewId,
    findProjectionForViewId,
    insertFrozenNote,
    pushEditedNoteUndo,
    pushMembershipUndo,
    resolveInteractionClipFloor,
    snapshotClipNotes,
    storedNoteId,
} from './interactionModel';
import { handlePianoRollStepInputKeys } from './keyboardStepInput';

type SelectedNoteWithClip = { note: MidiNote; ownerClipId: string };

type KeyboardPosition = {
    viewId: string;
    id: string;
    clipId: string;
    pitch: number;
    beat: number;
    displayBeat: number;
};

function collectSelectedWithClip(ctx: PianoRollInteractionContext): SelectedNoteWithClip[] {
    const { args } = ctx;
    const selected: SelectedNoteWithClip[] = [];
    for (const node of args.notes) {
        if (args.selectedNoteIds.has(node.id)) {
            selected.push({ note: node, ownerClipId: args.clipId });
        }
    }
    if (args.openedClipNotes) {
        for (const [oid, ns] of Object.entries(args.openedClipNotes)) {
            if (oid === args.clipId) {
                continue;
            }
            for (const node of ns) {
                if (args.selectedNoteIds.has(node.id)) {
                    selected.push({ note: node, ownerClipId: oid });
                }
            }
        }
    }
    return selected;
}

function collectSelectedWithClipCopies(ctx: PianoRollInteractionContext): SelectedNoteWithClip[] {
    const { args } = ctx;
    const selected: SelectedNoteWithClip[] = [];
    for (const node of args.notes) {
        if (args.selectedNoteIds.has(node.id)) {
            selected.push({ note: cloneMidiNote(node), ownerClipId: args.clipId });
        }
    }
    if (args.openedClipNotes) {
        for (const [oid, ns] of Object.entries(args.openedClipNotes)) {
            if (oid === args.clipId) {
                continue;
            }
            for (const node of ns) {
                if (args.selectedNoteIds.has(node.id)) {
                    selected.push({ note: cloneMidiNote(node), ownerClipId: oid });
                }
            }
        }
    }
    return selected;
}

function collectDuplicateForwardTargets(ctx: PianoRollInteractionContext): SelectedNoteWithClip[] {
    if (ctx.args.selectedNoteIds.size > 0) {
        return collectSelectedWithClip(ctx);
    }
    return ctx.args.notes.map((node) => ({ note: node, ownerClipId: ctx.args.clipId }));
}

function editFrozenDeleteRows(
    ctx: PianoRollInteractionContext,
    notesWithClip: SelectedNoteWithClip[]
): SelectedNoteWithClip[] {
    const { args } = ctx;
    const editedOriginalRows = new Set<string>();
    return notesWithClip.filter(({ note }) => {
        const owner = findProjectionForViewId(args.takeProjections, note.id)?.ownersByViewId.get(note.id);
        if (!owner) {
            return true;
        }
        const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
        if (!editedOriginalRows.has(key)) {
            editedOriginalRows.add(key);
            editFrozenNote(args.takeProjections, note.id, null);
        }
        return false;
    });
}

function deleteBaseSelectedNotes(ctx: PianoRollInteractionContext, uniqueBaseNotes: SelectedNoteWithClip[]): void {
    const { args } = ctx;
    const affectedClips = [...new Set(uniqueBaseNotes.map((entry) => entry.ownerClipId))];
    const clipSnapshots = affectedClips.map((oid) => ({ clipId: oid, before: snapshotClipNotes(oid) }));
    for (const { note, ownerClipId: oid } of uniqueBaseNotes) {
        const storedId = storedNoteId(args.takeProjections, note.id);
        removeMidiNote(oid, storedId);
    }
    if (uniqueBaseNotes.length > 0) {
        pushMembershipUndo(
            `Delete ${uniqueBaseNotes.length} note${uniqueBaseNotes.length > 1 ? 's' : ''}`,
            clipSnapshots.map((entry) => ({
                clipId: entry.clipId,
                before: entry.before,
                after: snapshotClipNotes(entry.clipId),
            }))
        );
    }
}

function deleteSelectedNotes(ctx: PianoRollInteractionContext): void {
    const { args } = ctx;
    const notesWithClip = collectSelectedWithClipCopies(ctx);
    // Undo must restore the exact prior notes — original ids and every
    // expression field — so each affected clip is snapshotted whole
    // before and after the removal instead of reconstructing notes.
    const baseNotesWithClip = editFrozenDeleteRows(ctx, notesWithClip);
    const uniqueBaseNotes = baseNotesWithClip.filter(
        ({ note, ownerClipId }, index) =>
            baseNotesWithClip.findIndex(
                (entry) =>
                    entry.ownerClipId === ownerClipId &&
                    storedNoteId(args.takeProjections, entry.note.id) === storedNoteId(args.takeProjections, note.id)
            ) === index
    );
    deleteBaseSelectedNotes(ctx, uniqueBaseNotes);
    args.setSelectedNoteIds(new Set());
}

function handleSelectAll(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): void {
    event.preventDefault();
    const { args } = ctx;
    const allIds = new Set(args.notes.map((node) => node.id));
    if (args.openedClipNotes) {
        for (const [oid, openedNotes] of Object.entries(args.openedClipNotes)) {
            if (oid === args.clipId) {
                continue;
            }
            for (const node of openedNotes) {
                allIds.add(node.id);
            }
        }
    }
    args.setSelectedNoteIds(allIds);
}

function collectForwardDuplicateRows(
    ctx: PianoRollInteractionContext,
    targets: SelectedNoteWithClip[],
    span: number
): Map<string, MidiNote[]> {
    const { args } = ctx;
    const byClip = new Map<string, MidiNote[]>();
    const duplicatedRows = new Set<string>();
    for (const { note, ownerClipId: oid } of targets) {
        const original =
            findProjectionForViewId(args.takeProjections, note.id)?.ownersByViewId.get(note.id)?.row ??
            findBaseGapOwnerForViewId(args.takeProjections, note.id)?.row;
        const key = JSON.stringify([oid, original?.id ?? note.id]);
        if (duplicatedRows.has(key)) {
            continue;
        }
        duplicatedRows.add(key);
        const inserted = insertFrozenNote({
            takeProjections: args.takeProjections,
            ownerClipId: oid,
            beat: note.startBeat + span,
            pitch: note.pitch,
            duration: note.duration,
            velocity: note.velocity,
            copiedNote: note,
        });
        if (inserted) {
            continue;
        }
        const arr = byClip.get(oid) ?? [];
        arr.push(note);
        byClip.set(oid, arr);
    }
    return byClip;
}

function commitForwardDuplicateCopies(
    ctx: PianoRollInteractionContext,
    byClip: Map<string, MidiNote[]>,
    span: number
): void {
    const { args } = ctx;
    const allCopyIds: string[] = [];
    const copyByClip: Array<{ clipId: string; notes: ReturnType<typeof snapshotClipNotes> }> = [];
    for (const [cid, clipNotes] of byClip) {
        const copies = batchAddMidiNotes(
            cid,
            clipNotes.map((node) => ({
                ...node,
                id: undefined,
                startBeat: node.startBeat + span,
            }))
        );
        allCopyIds.push(...copies.map((context) => context.id));
        copyByClip.push({ clipId: cid, notes: copies });
    }
    if (copyByClip.length > 0) {
        pushUndoEntry(
            `Duplicate ${allCopyIds.length} note${allCopyIds.length > 1 ? 's' : ''} forward`,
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

function handleDuplicateForward(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): void {
    event.preventDefault();
    // Prevent global arrangement.duplicateClip shortcut from also firing
    event.nativeEvent.stopImmediatePropagation();
    const targetsWithClip = collectDuplicateForwardTargets(ctx);
    if (targetsWithClip.length === 0) {
        return;
    }
    const allTargetNotes = targetsWithClip.map((time) => time.note);
    const selStart = Math.min(...allTargetNotes.map((node) => node.startBeat));
    const selEnd = Math.max(...allTargetNotes.map((node) => node.startBeat + node.duration));
    const span = selEnd - selStart;
    const byClip = collectForwardDuplicateRows(ctx, targetsWithClip, span);
    commitForwardDuplicateCopies(ctx, byClip, span);
}

function getSingleClipForSelection(ctx: PianoRollInteractionContext): string | null {
    const { args } = ctx;
    if ([...args.selectedNoteIds].some((id) => findProjectionForViewId(args.takeProjections, id))) {
        return null;
    }
    const primaryHasSelected = args.notes.some((node) => args.selectedNoteIds.has(node.id));
    let ownerClip: string | null = primaryHasSelected ? args.clipId : null;
    if (args.openedClipNotes) {
        for (const [oid, openedNotes] of Object.entries(args.openedClipNotes)) {
            if (oid === args.clipId) {
                continue;
            }
            const hasSelected = openedNotes.some((node) => args.selectedNoteIds.has(node.id));
            if (hasSelected) {
                if (ownerClip !== null && ownerClip !== oid) {
                    return null;
                }
                ownerClip = oid;
            }
        }
    }
    return ownerClip;
}

function selectedStoredIds(ctx: PianoRollInteractionContext): string[] {
    return [...new Set(Array.from(ctx.args.selectedNoteIds, (id) => storedNoteId(ctx.args.takeProjections, id)))];
}

function tryLegatoKey(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): void {
    const { args } = ctx;
    if (!(
        event.key === 'l' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !args.stepInput &&
        args.selectedNoteIds.size > 0
    )) {
        return;
    }
    const singleClip = getSingleClipForSelection(ctx);
    if (singleClip === null) {
        return;
    }
    event.preventDefault();
    const ids = selectedStoredIds(ctx);
    const snapshotBefore = snapshotClipNotes(singleClip);
    legatoNotes(singleClip, ids);
    const snapshotAfter = snapshotClipNotes(singleClip);
    pushEditedNoteUndo({
        label: 'Legato notes',
        clipId: singleClip,
        before: snapshotBefore,
        after: snapshotAfter,
        editedIds: ids,
    });
}

function trySplitKey(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): void {
    const { args } = ctx;
    if (!(event.key === 'S' && event.shiftKey && !event.metaKey && !event.ctrlKey && args.selectedNoteIds.size > 0)) {
        return;
    }
    const singleClip = getSingleClipForSelection(ctx);
    if (singleClip === null) {
        return;
    }
    // The transport playhead is an arrangement beat; the transform wants the
    // clip-relative beat under it. A playhead outside the clip's visible span
    // splits nothing.
    const splitBeat = readClipPlayheadBeat(singleClip);
    if (splitBeat === undefined) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    const ids = selectedStoredIds(ctx);
    const snapshotBefore = snapshotClipNotes(singleClip);
    splitNoteAtBeat(singleClip, ids, splitBeat);
    const snapshotAfter = snapshotClipNotes(singleClip);
    pushMembershipUndo('Split notes at cursor', [{ clipId: singleClip, before: snapshotBefore, after: snapshotAfter }]);
    args.setSelectedNoteIds(new Set());
}

function tryJoinKey(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): void {
    const { args } = ctx;
    if (!(
        event.key === 'j' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !args.stepInput &&
        args.selectedNoteIds.size >= 2
    )) {
        return;
    }
    const singleClip = getSingleClipForSelection(ctx);
    if (singleClip === null) {
        return;
    }
    event.preventDefault();
    const ids = selectedStoredIds(ctx);
    const snapshotBefore = snapshotClipNotes(singleClip);
    joinNotes(singleClip, ids);
    const snapshotAfter = snapshotClipNotes(singleClip);
    pushMembershipUndo('Join notes', [{ clipId: singleClip, before: snapshotBefore, after: snapshotAfter }]);
    args.setSelectedNoteIds(new Set());
}

function applyKeyboardPositions(
    ctx: PianoRollInteractionContext,
    input: { before: KeyboardPosition[]; after: KeyboardPosition[]; edit: 'nudge' | 'transpose' }
): { baseBefore: KeyboardPosition[]; baseAfter: KeyboardPosition[] } {
    const { args } = ctx;
    const editedOriginalRows = new Set<string>();
    const editedBaseRows = new Set<string>();
    const baseBefore: KeyboardPosition[] = [];
    const baseAfter: KeyboardPosition[] = [];
    for (const [index, next] of input.after.entries()) {
        const owner = findProjectionForViewId(args.takeProjections, next.viewId)?.ownersByViewId.get(next.viewId);
        if (owner) {
            const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
            if (!editedOriginalRows.has(key)) {
                editedOriginalRows.add(key);
                if (input.edit === 'nudge') {
                    editFrozenNote(args.takeProjections, next.viewId, { startBeat: next.displayBeat });
                } else {
                    editFrozenNote(args.takeProjections, next.viewId, { pitch: next.pitch });
                }
            }
            continue;
        }
        const key = JSON.stringify([next.clipId, next.id]);
        if (editedBaseRows.has(key)) {
            continue;
        }
        editedBaseRows.add(key);
        moveMidiNote(next.clipId, next.id, next.pitch, next.beat);
        const original = input.before[index];
        if (original) {
            baseBefore.push(original);
            baseAfter.push(next);
        }
    }
    return { baseBefore, baseAfter };
}

function pushKeyboardPositionUndo(baseBefore: KeyboardPosition[], baseAfter: KeyboardPosition[], label: string): void {
    pushUndoEntry(
        label,
        () => {
            for (const param of baseBefore) {
                moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
            }
        },
        () => {
            for (const param of baseAfter) {
                moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
            }
        }
    );
}

function nudgeSelection(
    ctx: PianoRollInteractionContext,
    selectedWithClip: SelectedNoteWithClip[],
    delta: number
): void {
    const { args } = ctx;
    const before: KeyboardPosition[] = selectedWithClip.map(({ note, ownerClipId: oid }) => ({
        viewId: note.id,
        id: storedNoteId(args.takeProjections, note.id),
        clipId: oid,
        beat: findBaseGapOwnerForViewId(args.takeProjections, note.id)?.row.startBeat ?? note.startBeat,
        displayBeat: note.startBeat,
        pitch: note.pitch,
    }));
    const after = before.map((entry) => {
        const floor = resolveInteractionClipFloor(args, entry.clipId);
        return {
            ...entry,
            beat: Math.max(floor, entry.beat + delta),
            displayBeat: Math.max(floor, entry.displayBeat + delta),
        };
    });
    const { baseBefore, baseAfter } = applyKeyboardPositions(ctx, { before, after, edit: 'nudge' });
    if (baseBefore.length > 0) {
        pushKeyboardPositionUndo(
            baseBefore,
            baseAfter,
            `Nudge ${baseBefore.length} note${baseBefore.length > 1 ? 's' : ''}`
        );
    }
}

function transposeSelection(
    ctx: PianoRollInteractionContext,
    selectedWithClip: SelectedNoteWithClip[],
    delta: number
): void {
    const { args } = ctx;
    const before: KeyboardPosition[] = selectedWithClip.map(({ note, ownerClipId: oid }) => ({
        viewId: note.id,
        id: storedNoteId(args.takeProjections, note.id),
        clipId: oid,
        pitch: note.pitch,
        beat: findBaseGapOwnerForViewId(args.takeProjections, note.id)?.row.startBeat ?? note.startBeat,
        displayBeat: note.startBeat,
    }));
    const after = before.map((entry) => ({ ...entry, pitch: clampMidiData7(entry.pitch + delta) }));
    const { baseBefore, baseAfter } = applyKeyboardPositions(ctx, { before, after, edit: 'transpose' });
    if (baseBefore.length > 0) {
        pushKeyboardPositionUndo(
            baseBefore,
            baseAfter,
            `Transpose ${delta > 0 ? '+' : ''}${delta} semitone${Math.abs(delta) !== 1 ? 's' : ''}`
        );
    }
}

function handleArrowKeys(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): void {
    const { args } = ctx;
    if (
        event.key !== 'ArrowLeft' &&
        event.key !== 'ArrowRight' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'ArrowDown'
    ) {
        return;
    }
    const selectedWithClip = collectSelectedWithClip(ctx);
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        let delta = -args.gridSnap;
        if (event.key === 'ArrowRight') {
            delta = args.gridSnap;
        }
        nudgeSelection(ctx, selectedWithClip, delta);
        return;
    }
    event.preventDefault();
    const semis = event.shiftKey ? 12 : 1;
    let delta = -semis;
    if (event.key === 'ArrowUp') {
        delta = semis;
    }
    transposeSelection(ctx, selectedWithClip, delta);
}

function refuseFrozenKeyEdit(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): boolean {
    const { args, targets } = ctx;
    const keyContext = {
        selectedNoteIds: args.selectedNoteIds,
        stepInput: args.stepInput,
        owners: targets.owners,
        isTakeView: (noteId: string) => findProjectionForViewId(args.takeProjections, noteId),
    };
    if (refuseNoteEditOnFrozenTrack(keyClips(event, keyContext))) {
        event.preventDefault();
        event.nativeEvent.stopImmediatePropagation();
        return true;
    }
    return false;
}

function handleDeleteShortcut(ctx: PianoRollInteractionContext, event: KeyboardEvent<HTMLCanvasElement>): void {
    // The focused piano roll owns Delete / Backspace even with nothing
    // selected: claiming the key (preventDefault) keeps the global layer
    // from deleting arrangement clips behind the editor. Every key this
    // handler consumes is claimed the same way; keys it leaves alone
    // (undo, Space, save, ...) stay with the global shortcut layer.
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        if (ctx.args.selectedNoteIds.size > 0) {
            deleteSelectedNotes(ctx);
        }
    }
}

function isSelectAllShortcut(event: KeyboardEvent<HTMLCanvasElement>): boolean {
    return event.key === 'a' && (event.metaKey || event.ctrlKey);
}

function isDuplicateShortcut(event: KeyboardEvent<HTMLCanvasElement>): boolean {
    return event.key === 'd' && (event.metaKey || event.ctrlKey) && !event.shiftKey;
}

export function handlePianoRollKeyDown(
    ctx: PianoRollInteractionContext,
    event: KeyboardEvent<HTMLCanvasElement>
): void {
    const { args, refs } = ctx;
    if (event.key === 'Escape' && refs.cancelLasso()) {
        event.preventDefault();
        return;
    }
    if (refuseFrozenKeyEdit(ctx, event)) {
        return;
    }
    handleDeleteShortcut(ctx, event);
    if (isSelectAllShortcut(event)) {
        handleSelectAll(ctx, event);
    }
    // ── A2: Ctrl/Cmd+D — Duplicate selection forward ───────────────────
    if (isDuplicateShortcut(event)) {
        handleDuplicateForward(ctx, event);
    }
    // ── A4: L — Legato ─────────────────────────────────────────────────
    tryLegatoKey(ctx, event);
    // ── A5: Shift+S — Split at cursor ──────────────────────────────────
    trySplitKey(ctx, event);
    // ── A6: J — Join adjacent same-pitch notes ─────────────────────────
    tryJoinKey(ctx, event);
    if (!args.stepInput && args.selectedNoteIds.size > 0) {
        handleArrowKeys(ctx, event);
    }
    if (args.stepInput) {
        handlePianoRollStepInputKeys(ctx, event);
    }
}
