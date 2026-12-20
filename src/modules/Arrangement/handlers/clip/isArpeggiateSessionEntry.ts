import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { isValidMidiNoteSnapshot, projectSyncopatedArpeggio } from '#/modules/MIDI/useCases';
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

function hasArpeggiateGuardFields(payload: ArpeggiatePayload): boolean {
    return (
        payload.addedNotes !== undefined ||
        payload.clipName !== undefined ||
        payload.expectedClipLocked !== undefined ||
        payload.expectedNotes !== undefined ||
        payload.expectedTrackFrozen !== undefined ||
        payload.expectedTrackId !== undefined ||
        payload.trackName !== undefined
    );
}

function matchesSyncopatedArpeggioProjection(
    expectedNotes: readonly MidiClipNoteSnapshot[],
    addedNotes: readonly MidiClipNoteSnapshot[]
): boolean {
    const projection = projectSyncopatedArpeggio({ notes: expectedNotes });
    if (!projection) {
        return false;
    }
    return valuesEqual(
        projection.addedNotes,
        addedNotes.map(({ id: _id, ...note }) => note)
    );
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
 * A saved arpeggio is replayable only when its expected notes project to the exact added notes
 * and its restore pair is that output's exact swap, under a writable guard bound to the track and
 * eligibility flags the forward action declared. The legacy inverse-less entry the handler still
 * describes for an unguarded payload is accepted only in that exact inert shape; partial guards or
 * a legacy action paired with a restore leg carry no replay authority.
 */
export function isArpeggiateSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'arpeggiate') {
        return false;
    }
    if (!hasArpeggiateGuardFields(action.payload)) {
        return inverseAction === null && redoAction === undefined;
    }
    const guarded = readGuardedArpeggiatePayload(action.payload);
    if (guarded === null) {
        return false;
    }
    if (!matchesSyncopatedArpeggioProjection(guarded.expectedNotes, guarded.addedNotes)) {
        return false;
    }
    const replacementNotes = [...guarded.expectedNotes, ...guarded.addedNotes];
    if (!isRestoreAction(inverseAction) || !isRestoreAction(redoAction)) {
        return false;
    }
    return hasMatchingArpeggioRestorePair(guarded, inverseAction.payload, redoAction.payload, replacementNotes);
}
