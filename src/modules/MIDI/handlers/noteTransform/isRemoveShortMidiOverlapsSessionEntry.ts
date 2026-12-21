import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { isMidiNoteSnapshot } from '../../transformers/isMidiNoteSnapshot';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';
import { projectShortMidiOverlapRemoval } from '../../useCases/midiNoteTransforms/projectShortMidiOverlapRemoval';

type RestoreAction = Extract<AppAction, { type: 'restoreMidiClipNotes' }>;
type RestorePayload = RestoreAction['payload'];
type RemoveShortMidiOverlapsPayload = Extract<AppAction, { type: 'removeShortMidiOverlaps' }>['payload'];

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isRestoreAction(action: AppAction | null | undefined): action is RestoreAction {
    return action?.type === 'restoreMidiClipNotes';
}

function hasSnapshots(payload: RestorePayload, clipId: string): boolean {
    return payload.clipId === clipId && isMidiNoteSnapshot(payload.notes) && isMidiNoteSnapshot(payload.expectedNotes);
}

function hasRemoveShortMidiOverlapsTarget(payload: RemoveShortMidiOverlapsPayload): boolean {
    return (
        isNonEmptyString(payload.clipId) &&
        isNonEmptyString(payload.expectedTrackId) &&
        typeof payload.trackName === 'string' &&
        typeof payload.clipName === 'string'
    );
}

function hasRemoveShortMidiOverlapsPolicy(payload: RemoveShortMidiOverlapsPayload): boolean {
    return (
        payload.expectedTrackFrozen === false &&
        payload.expectedClipLocked === false &&
        Number.isFinite(payload.expectedTempo) &&
        payload.expectedTempo > 0 &&
        Number.isFinite(payload.maximumOverlapMs) &&
        payload.maximumOverlapMs > 0 &&
        isMidiNoteSnapshot(payload.expectedNotes)
    );
}

function planRemoveShortMidiOverlapsSessionEntry(payload: RemoveShortMidiOverlapsPayload) {
    if (!hasRemoveShortMidiOverlapsTarget(payload) || !hasRemoveShortMidiOverlapsPolicy(payload)) {
        return null;
    }
    const projected = projectShortMidiOverlapRemoval({
        notes: payload.expectedNotes,
        tempo: payload.expectedTempo,
        maximumOverlapMs: payload.maximumOverlapMs,
    });
    if (!projected || midiNotesEqual(projected.notes, payload.expectedNotes)) {
        return null;
    }
    return {
        clipId: payload.clipId,
        expectedGuard: {
            trackId: payload.expectedTrackId,
            expectedTrackFrozen: payload.expectedTrackFrozen,
            expectedClipLocked: payload.expectedClipLocked,
            expectedTempo: payload.expectedTempo,
        },
        expectedNotes: payload.expectedNotes,
        projectedNotes: projected.notes,
    };
}

function hasMatchingRemoveShortMidiOverlapsRestorePair(
    planned: NonNullable<ReturnType<typeof planRemoveShortMidiOverlapsSessionEntry>>,
    inverse: RestorePayload,
    redo: RestorePayload
): boolean {
    if (!hasSnapshots(inverse, planned.clipId) || !hasSnapshots(redo, planned.clipId)) {
        return false;
    }
    return (
        jsonValuesEqual(inverse.noteTransformReplayGuard, planned.expectedGuard) &&
        jsonValuesEqual(redo.noteTransformReplayGuard, planned.expectedGuard) &&
        midiNotesEqual(inverse.notes, planned.expectedNotes) &&
        midiNotesEqual(inverse.expectedNotes, planned.projectedNotes) &&
        midiNotesEqual(redo.notes, planned.projectedNotes) &&
        midiNotesEqual(redo.expectedNotes, planned.expectedNotes)
    );
}

/**
 * A saved short-overlap removal is replayable only when its forward action carries the notes,
 * tempo and overlap policy that reproduce the very notes the guarded inverse restores, and its
 * inverse and redo are that exact pair swapped under the same eligibility and tempo guard.
 */
export function isRemoveShortMidiOverlapsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'removeShortMidiOverlaps') {
        return false;
    }
    const planned = planRemoveShortMidiOverlapsSessionEntry(action.payload);
    if (planned === null) {
        return false;
    }
    if (!isRestoreAction(inverseAction) || !isRestoreAction(redoAction)) {
        return false;
    }
    return hasMatchingRemoveShortMidiOverlapsRestorePair(planned, inverseAction.payload, redoAction.payload);
}
