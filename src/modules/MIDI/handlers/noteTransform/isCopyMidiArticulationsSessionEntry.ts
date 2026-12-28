import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { isRecord } from '#/utils/structuralEquality';

import { copyMidiArticulationsToNotes } from '../../transformers/copyMidiArticulationsToNotes';
import { isMidiNoteSnapshot } from '../../transformers/isMidiNoteSnapshot';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';

type RestoreAction = Extract<AppAction, { type: 'restoreMidiClipNotes' }>;
type RestorePayload = RestoreAction['payload'];
type CopyPayload = Extract<AppAction, { type: 'copyMidiArticulations' }>['payload'];

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isRestoreAction(action: AppAction | null | undefined): action is RestoreAction {
    return action?.type === 'restoreMidiClipNotes';
}

function isNotePairList(value: unknown): value is CopyPayload['notePairs'] {
    return (
        Array.isArray(value) &&
        value.every(
            (pair) => isRecord(pair) && typeof pair.sourceNoteId === 'string' && typeof pair.targetNoteId === 'string'
        )
    );
}

function hasSnapshots(payload: RestorePayload, clipId: string): boolean {
    return payload.clipId === clipId && isMidiNoteSnapshot(payload.notes) && isMidiNoteSnapshot(payload.expectedNotes);
}

function planCopyMidiArticulationsSessionEntry(payload: CopyPayload) {
    if (
        !isNonEmptyString(payload.trackId) ||
        !isNonEmptyString(payload.sourceClipId) ||
        !isNonEmptyString(payload.targetClipId) ||
        !isNotePairList(payload.notePairs) ||
        !isMidiNoteSnapshot(payload.expectedSourceNotes) ||
        !isMidiNoteSnapshot(payload.expectedTargetNotes) ||
        payload.expectedTrackFrozen !== false ||
        payload.expectedSourceClipLocked !== false ||
        payload.expectedTargetClipLocked !== false
    ) {
        return null;
    }
    const nextTargetNotes = copyMidiArticulationsToNotes({
        sourceNotes: payload.expectedSourceNotes,
        targetNotes: payload.expectedTargetNotes,
        notePairs: payload.notePairs,
    });
    if (!nextTargetNotes || midiNotesEqual(nextTargetNotes, payload.expectedTargetNotes)) {
        return null;
    }
    return {
        expectedGuard: {
            trackId: payload.trackId,
            sourceClipId: payload.sourceClipId,
            expectedSourceNotes: payload.expectedSourceNotes,
            expectedTrackFrozen: payload.expectedTrackFrozen,
            expectedSourceClipLocked: payload.expectedSourceClipLocked,
            expectedTargetClipLocked: payload.expectedTargetClipLocked,
        },
        expectedTargetNotes: payload.expectedTargetNotes,
        nextTargetNotes,
        targetClipId: payload.targetClipId,
    };
}

function hasMatchingCopyRestorePair(
    planned: NonNullable<ReturnType<typeof planCopyMidiArticulationsSessionEntry>>,
    inverse: RestorePayload,
    redo: RestorePayload
): boolean {
    if (!hasSnapshots(inverse, planned.targetClipId) || !hasSnapshots(redo, planned.targetClipId)) {
        return false;
    }
    return (
        jsonValuesEqual(inverse.articulationReplayGuard, planned.expectedGuard) &&
        jsonValuesEqual(redo.articulationReplayGuard, planned.expectedGuard) &&
        midiNotesEqual(inverse.notes, planned.expectedTargetNotes) &&
        midiNotesEqual(inverse.expectedNotes, planned.nextTargetNotes) &&
        midiNotesEqual(redo.notes, planned.nextTargetNotes) &&
        midiNotesEqual(redo.expectedNotes, planned.expectedTargetNotes)
    );
}

/**
 * A saved articulation copy is replayable only when its forward snapshots and note pairs yield
 * exactly the target notes its restore pair writes, under the articulation guard that restates the
 * source clip, its notes and the eligibility flags the forward payload declared.
 */
export function isCopyMidiArticulationsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'copyMidiArticulations') {
        return false;
    }
    const planned = planCopyMidiArticulationsSessionEntry(action.payload);
    if (planned === null) {
        return false;
    }
    if (!isRestoreAction(inverseAction) || !isRestoreAction(redoAction)) {
        return false;
    }
    return hasMatchingCopyRestorePair(planned, inverseAction.payload, redoAction.payload);
}
