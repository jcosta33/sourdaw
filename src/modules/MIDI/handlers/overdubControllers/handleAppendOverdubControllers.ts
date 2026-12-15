import { createHandler } from '#/utils/createHandler';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type OverdubControllerRowIds, type OverdubControllerRowsSnapshot } from '../../events/midiAppActions';
import { isOverdubControllerIdsPayload } from '../../transformers/isOverdubControllerIdsPayload';
import { isOverdubControllerRowsPayload } from '../../transformers/isOverdubControllerRowsPayload';
import { appendRecordedMidiControllers } from '../../useCases/recordedControllerTake/appendRecordedMidiControllers';
import { readControllerListPresence } from '../../useCases/recordedControllerTake/readControllerListPresence';
import { readOverdubRowsToAppend } from '../../useCases/recordedControllerTake/readOverdubRowsToAppend';

function isInOrderSubsequence(subIds: readonly string[], fullIds: readonly string[]): boolean {
    let fullIndex = 0;
    for (const id of subIds) {
        while (fullIndex < fullIds.length && fullIds[fullIndex] !== id) {
            fullIndex += 1;
        }
        if (fullIndex >= fullIds.length) {
            return false;
        }
        fullIndex += 1;
    }
    return true;
}

function isNoopOverdubRows(clips: readonly OverdubControllerRowsSnapshot[]): boolean {
    return clips.every(
        (clip) => (clip.notes?.length ?? 0) === 0 && clip.cc.length === 0 && clip.pitchBend.length === 0
    );
}

function indexForwardClipsById(
    clips: readonly OverdubControllerRowsSnapshot[]
): Map<string, OverdubControllerRowsSnapshot> | null {
    const byId = new Map<string, OverdubControllerRowsSnapshot>();
    for (const clip of clips) {
        if (byId.has(clip.clipId)) {
            return null;
        }
        byId.set(clip.clipId, clip);
    }
    return byId;
}

function isMatchingInverseClip(
    forwardClip: OverdubControllerRowsSnapshot,
    inverseClip: OverdubControllerRowIds
): boolean {
    const removedCount =
        (inverseClip.noteIds?.length ?? 0) + inverseClip.ccIds.length + inverseClip.pitchBendIds.length;
    if (removedCount === 0) {
        return false;
    }
    const forwardNoteIds = (forwardClip.notes ?? []).map((note) => note.id);
    if (forwardNoteIds.length === 0) {
        if (inverseClip.noteIds !== undefined) {
            return false;
        }
    } else if (
        inverseClip.noteIds !== undefined &&
        (inverseClip.noteIds.length === 0 || !isInOrderSubsequence(inverseClip.noteIds, forwardNoteIds))
    ) {
        return false;
    }
    const forwardCcIds = forwardClip.cc.map((row) => row.id);
    if (!isInOrderSubsequence(inverseClip.ccIds, forwardCcIds)) {
        return false;
    }
    const forwardBendIds = forwardClip.pitchBend.map((row) => row.id);
    return isInOrderSubsequence(inverseClip.pitchBendIds, forwardBendIds);
}

function hasMatchingInverseClips(
    forwardClipsById: ReadonlyMap<string, OverdubControllerRowsSnapshot>,
    inverseClips: readonly OverdubControllerRowIds[]
): boolean {
    const seenInverseClipIds = new Set<string>();
    for (const inverseClip of inverseClips) {
        if (seenInverseClipIds.has(inverseClip.clipId)) {
            return false;
        }
        seenInverseClipIds.add(inverseClip.clipId);
        const forwardClip = forwardClipsById.get(inverseClip.clipId);
        if (!forwardClip || !isMatchingInverseClip(forwardClip, inverseClip)) {
            return false;
        }
    }
    return true;
}

function isOverdubControllerSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'appendOverdubControllers' ||
        entry.inverseAction?.type !== 'removeOverdubControllers' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const forwardPayload = entry.action.payload;
    const inversePayload = entry.inverseAction.payload;
    if (!isOverdubControllerRowsPayload(forwardPayload) || !isOverdubControllerIdsPayload(inversePayload)) {
        return false;
    }
    if (isNoopOverdubRows(forwardPayload.clips) || inversePayload.clips.length === 0) {
        return false;
    }
    const forwardClipsById = indexForwardClipsById(forwardPayload.clips);
    if (!forwardClipsById) {
        return false;
    }
    return hasMatchingInverseClips(forwardClipsById, inversePayload.clips);
}

/**
 * Land one overdub pass's controller and pitch-bend rows as a single history
 * entry. The rows come in the payload with the ids they keep, so Redo replays
 * this action unchanged and the inverse removes exactly the rows `execute` wrote
 * (`readOverdubRowsToAppend` is the one reading of what that is).
 */
export const handleAppendOverdubControllers = createHandler<'appendOverdubControllers'>({
    validate: (action) => isOverdubControllerRowsPayload(action.payload),
    validateSessionEntry: isOverdubControllerSessionEntry,
    execute: (action) => {
        const toAppend = readOverdubRowsToAppend(action.payload.clips);
        for (const clip of toAppend) {
            appendRecordedMidiControllers(clip);
        }
        return { status: toAppend.length > 0 ? 'written' : 'no-write' };
    },
    describe: (action) => {
        const label = action.payload.clips.some((clip) => (clip.notes?.length ?? 0) > 0)
            ? 'Record overdub'
            : 'Record overdub controllers';
        const toAppend = readOverdubRowsToAppend(action.payload.clips);
        if (toAppend.length === 0) {
            return { label, inverseAction: null };
        }
        return {
            label,
            inverseAction: {
                type: 'removeOverdubControllers',
                payload: {
                    clips: toAppend.map((clip) => {
                        const present = readControllerListPresence(clip.clipId);
                        const clipIds: {
                            clipId: string;
                            noteIds?: string[];
                            notesListExisted?: boolean;
                            ccIds: string[];
                            pitchBendIds: string[];
                            ccListExisted: boolean;
                            pitchBendListExisted: boolean;
                        } = {
                            clipId: clip.clipId,
                            ccIds: clip.cc.map((row) => row.id),
                            pitchBendIds: clip.pitchBend.map((row) => row.id),
                            ccListExisted: present.cc,
                            pitchBendListExisted: present.pitchBend,
                        };
                        if (clip.notes && clip.notes.length > 0) {
                            clipIds.noteIds = clip.notes.map((note) => note.id);
                            clipIds.notesListExisted = present.notes;
                        }
                        return clipIds;
                    }),
                },
            },
        };
    },
    undoable: true,
    isNoop: (action) => isNoopOverdubRows(action.payload.clips),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
});
