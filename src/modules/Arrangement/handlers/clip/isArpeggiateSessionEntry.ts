import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import {
    isValidMidiNoteSnapshot,
    matchesArpeggioProjection,
    projectSyncopatedArpeggio,
    readArpeggioSettings,
} from '#/modules/MIDI/useCases';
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
    return { addedNotes, clipId, expectedNotes, expectedTrackId };
}

function hasSnapshots(payload: RestorePayload, clipId: string): boolean {
    return (
        payload.clipId === clipId &&
        isValidMidiNoteSnapshot(payload.notes) &&
        isValidMidiNoteSnapshot(payload.expectedNotes)
    );
}

type ArpeggioRestorePair = {
    clipId: string;
    trackId: string;
    sourceNotes: RestorePayload['notes'];
    resultNotes: RestorePayload['notes'];
};

/** Whether the legs are the exact swap between source and result under one writable guard. */
function hasMatchingArpeggioRestorePair(
    { clipId, trackId, sourceNotes, resultNotes }: ArpeggioRestorePair,
    inverse: RestorePayload,
    redo: RestorePayload
): boolean {
    if (!hasSnapshots(inverse, clipId) || !hasSnapshots(redo, clipId)) {
        return false;
    }
    const expectedGuard = { trackId, expectedTrackFrozen: false, expectedClipLocked: false };
    return (
        valuesEqual(inverse.noteTransformReplayGuard, expectedGuard) &&
        valuesEqual(redo.noteTransformReplayGuard, expectedGuard) &&
        valuesEqual(inverse.notes, sourceNotes) &&
        valuesEqual(inverse.expectedNotes, resultNotes) &&
        valuesEqual(redo.notes, resultNotes) &&
        valuesEqual(redo.expectedNotes, sourceNotes)
    );
}

function isDirectArpeggioPair(payload: ArpeggiatePayload, inverse: RestorePayload, redo: RestorePayload): boolean {
    const settings = readArpeggioSettings(payload);
    const trackId = inverse.noteTransformReplayGuard?.trackId;
    const { notes: sourceNotes, expectedNotes: resultNotes } = inverse;
    if (settings === null || !isNonEmptyString(trackId) || !isNonEmptyString(payload.clipId)) {
        return false;
    }
    if (!hasMatchingArpeggioRestorePair({ clipId: payload.clipId, trackId, sourceNotes, resultNotes }, inverse, redo)) {
        return false;
    }
    return (
        !valuesEqual(sourceNotes, resultNotes) &&
        matchesArpeggioProjection({ notes: sourceNotes, result: resultNotes, ...settings })
    );
}

/**
 * A guarded arpeggio is replayable only when its expected notes project to the exact added notes
 * and its restore pair is that output's exact swap, under a writable guard bound to the track and
 * eligibility flags the forward action declared. A direct arpeggio carries no guard, so its pair
 * must swap a source and an arpeggio of that source under one writable track guard. Sessions saved
 * before a direct arpeggio described an inverse hold the entry with neither leg, which stays
 * accepted; partial guards or a single restore leg carry no replay authority.
 */
export function isArpeggiateSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'arpeggiate') {
        return false;
    }
    if (!hasArpeggiateGuardFields(action.payload)) {
        if (inverseAction === null && redoAction === undefined) {
            return true;
        }
        if (!isRestoreAction(inverseAction) || !isRestoreAction(redoAction)) {
            return false;
        }
        return isDirectArpeggioPair(action.payload, inverseAction.payload, redoAction.payload);
    }
    const guarded = readGuardedArpeggiatePayload(action.payload);
    if (guarded === null) {
        return false;
    }
    if (!matchesSyncopatedArpeggioProjection(guarded.expectedNotes, guarded.addedNotes)) {
        return false;
    }
    if (!isRestoreAction(inverseAction) || !isRestoreAction(redoAction)) {
        return false;
    }
    return hasMatchingArpeggioRestorePair(
        {
            clipId: guarded.clipId,
            trackId: guarded.expectedTrackId,
            sourceNotes: guarded.expectedNotes,
            resultNotes: [...guarded.expectedNotes, ...guarded.addedNotes],
        },
        inverseAction.payload,
        redoAction.payload
    );
}
