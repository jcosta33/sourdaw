import { pushUndoEntry } from '#/modules/Command/useCases';
import { batchAddMidiNotes, removeNotesByIds } from '#/modules/MIDI/useCases';
import { clampMidiData7 } from '#/utils/midiData';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';

import {
    type PianoRollInteractionArgs,
    type PianoRollInteractionContext,
    appendNotesToClip,
    buildNoteOwnershipMaps,
    findBaseGapOwnerForViewId,
    findProjectionForViewId,
    insertFrozenNote,
    resolveInteractionClipFloor,
    type snapshotClipNotes,
} from './interactionModel';

type DragPreview = NonNullable<PianoRollInteractionArgs['dragPreviewRef']['current']>;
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
    const { noteToClip, allNotesMap } = buildNoteOwnershipMaps(args.notes, args.clipId, args.openedClipNotes);
    const byClip = new Map<string, MidiNote[]>();
    const duplicatedRows = new Set<string>();
    for (const id of preview.noteIds) {
        const node = allNotesMap.get(id);
        if (!node) {
            continue;
        }
        const cid = noteToClip.get(id) ?? noteClipId;
        const floor = resolveInteractionClipFloor(args, cid);
        const original = resolveDuplicateOriginal(ctx, id);
        const key = JSON.stringify([cid, original?.id ?? id]);
        if (duplicatedRows.has(key)) {
            continue;
        }
        duplicatedRows.add(key);
        const inserted = insertFrozenNote({
            takeProjections: args.takeProjections,
            ownerClipId: cid,
            beat: Math.max(floor, node.startBeat + preview.beatDelta),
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

export function commitDuplicateDrag(
    ctx: PianoRollInteractionContext,
    noteClipId: string,
    preview: DragPreview & object
): void {
    const { args } = ctx;
    const byClip = collectDuplicateTargets(ctx, noteClipId, preview);
    const allCopyIds: string[] = [];
    const copyByClip: DuplicateTarget[] = [];
    for (const [cid, srcNotes] of byClip) {
        const floor = resolveInteractionClipFloor(args, cid);
        const copies = batchAddMidiNotes(
            cid,
            srcNotes.map((node) => ({
                ...node,
                id: undefined,
                pitch: clampMidiData7(node.pitch + preview.pitchDelta),
                startBeat: Math.max(floor, node.startBeat + preview.beatDelta),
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
