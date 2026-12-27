import { createHandler } from '#/utils/createHandler';

import { isOverdubControllerRowsPayload } from '../../transformers/isOverdubControllerRowsPayload';
import { appendRecordedMidiControllers } from '../../useCases/recordedControllerTake/appendRecordedMidiControllers';
import { readControllerListPresence } from '../../useCases/recordedControllerTake/readControllerListPresence';
import { readOverdubRowsToAppend } from '../../useCases/recordedControllerTake/readOverdubRowsToAppend';

import {
    findLockedOrFrozenOverdubClipConflict,
    findOverdubAppendRowContentConflict,
} from './findOverdubControllerConflict';
import { isOverdubControllerSessionEntry } from './isOverdubControllerSessionEntry';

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
        const protectionConflict = findLockedOrFrozenOverdubClipConflict(
            action.payload.clips.map((clip) => clip.clipId)
        );
        if (protectionConflict !== null) {
            return { status: 'conflict', reason: protectionConflict };
        }
        const contentConflict = findOverdubAppendRowContentConflict(action.payload.clips);
        if (contentConflict !== null) {
            return { status: 'conflict', reason: contentConflict };
        }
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
    isNoop: (action) =>
        action.payload.clips.every(
            (clip) => (clip.notes?.length ?? 0) === 0 && clip.cc.length === 0 && clip.pitchBend.length === 0
        ),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    canReportConflict: true,
});
