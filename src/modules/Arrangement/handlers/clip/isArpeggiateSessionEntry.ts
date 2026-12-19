import { isValidMidiNoteSnapshot } from '#/modules/MIDI/useCases';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

type RestoreAction = Extract<AppAction, { type: 'restoreMidiClipNotes' }>;
type RestorePayload = RestoreAction['payload'];
type ArpeggiatePayload = Extract<AppAction, { type: 'arpeggiate' }>['payload'];

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isRestoreAction(action: AppAction | null | undefined): action is RestoreAction {
    return action?.type === 'restoreMidiClipNotes';
}

function readGuardedArpeggiatePayload(payload: ArpeggiatePayload) {
    const {
        addedNotes,
        clipId,
        clipName,
        expectedClipLocked,
        expectedNotes,
        expectedTrackFrozen,
        expectedTrackId,
        trackName,
    } = payload;
    if (
        addedNotes === undefined ||
        expectedNotes === undefined ||
        typeof clipName !== 'string' ||
        typeof trackName !== 'string' ||
        expectedClipLocked !== false ||
        expectedTrackFrozen !== false ||
        !isNonEmptyString(clipId) ||
        !isNonEmptyString(expectedTrackId)
    ) {
        return null;
    }
    if (!isValidMidiNoteSnapshot(addedNotes) || !isValidMidiNoteSnapshot(expectedNotes)) {
        return null;
    }
    return { addedNotes, clipId, expectedClipLocked, expectedNotes, expectedTrackFrozen, expectedTrackId };
}

function hasSnapshots(payload: RestorePayload, clipId: string): boolean {
    return (
        payload.clipId === clipId &&
        isValidMidiNoteSnapshot(payload.notes) &&
        isValidMidiNoteSnapshot(payload.expectedNotes)
    );
}

function hasMatchingArpeggioRestorePair(
    guarded: NonNullable<ReturnType<typeof readGuardedArpeggiatePayload>>,
    inverse: RestorePayload,
    redo: RestorePayload,
    replacementNotes: RestorePayload['notes']
): boolean {
    if (!hasSnapshots(inverse, guarded.clipId) || !hasSnapshots(redo, guarded.clipId)) {
        return false;
    }
    const expectedGuard = {
        trackId: guarded.expectedTrackId,
        expectedTrackFrozen: guarded.expectedTrackFrozen,
        expectedClipLocked: guarded.expectedClipLocked,
    };
    return (
        valuesEqual(inverse.noteTransformReplayGuard, expectedGuard) &&
        valuesEqual(redo.noteTransformReplayGuard, expectedGuard) &&
        valuesEqual(inverse.notes, guarded.expectedNotes) &&
        valuesEqual(inverse.expectedNotes, replacementNotes) &&
        valuesEqual(redo.notes, replacementNotes) &&
        valuesEqual(redo.expectedNotes, guarded.expectedNotes)
    );
}

/**
 * A saved arpeggio is replayable only from its guarded payload: the restore pair must be the
 * exact expected-notes to expected-plus-added-notes swap, under a writable guard bound to the
 * track and eligibility flags the forward action declared. An unguarded or partial action carries
 * no replay authority.
 */
export function isArpeggiateSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'arpeggiate') {
        return false;
    }
    const guarded = readGuardedArpeggiatePayload(action.payload);
    if (guarded === null) {
        return false;
    }
    const replacementNotes = [...guarded.expectedNotes, ...guarded.addedNotes];
    if (valuesEqual(replacementNotes, guarded.expectedNotes)) {
        return false;
    }
    if (!isRestoreAction(inverseAction) || !isRestoreAction(redoAction)) {
        return false;
    }
    return hasMatchingArpeggioRestorePair(guarded, inverseAction.payload, redoAction.payload, replacementNotes);
}
