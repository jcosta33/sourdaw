import { beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type MidiClipNoteSnapshot } from '../../../events/midiClipDataSnapshots';
import { midiStore } from '../../../stores/midiStore';
import { handleCopyMidiArticulations } from '../handleCopyMidiArticulations';
import { handleInvertNotes } from '../handleInvertNotes';
import { handleQuantizeNoteLengths } from '../handleQuantizeNoteLengths';
import { handleQuantizeNotes } from '../handleQuantizeNotes';
import { handleRemoveShortMidiOverlaps } from '../handleRemoveShortMidiOverlaps';
import { handleRestoreMidiClipNotes } from '../handleRestoreMidiClipNotes';
import { handleRetrogradeNotes } from '../handleRetrogradeNotes';
import { handleScaleAllVelocities } from '../handleScaleAllVelocities';
import { handleSetAllVelocities } from '../handleSetAllVelocities';
import { handleTransposeNotes } from '../handleTransposeNotes';

const CLIP_ID = 'clip-melody';
const TARGET_CLIP_ID = 'clip-target';
const TRACK_ID = 'track-keys';

const MELODY_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'n-a', pitch: 60, startBeat: 0.1, duration: 0.3, velocity: 40, channel: 0 },
    { id: 'n-b', pitch: 64, startBeat: 1.2, duration: 0.6, velocity: 90, channel: 0 },
];

type EntryValidator = {
    validateSessionEntry?: (entry: HandlerSessionActionEntry) => boolean;
};

function validateWith(handler: EntryValidator, entry: HandlerSessionActionEntry): boolean {
    const validate = handler.validateSessionEntry;
    if (!validate) {
        throw new Error('Expected the handler to validate its saved session entries');
    }
    return validate(entry);
}

function describedEntry<Action extends AppAction>(
    handler: { describe: (action: Action) => HandlerDescribeResult },
    action: Action
): HandlerSessionActionEntry {
    const description = handler.describe(action);
    return { action, inverseAction: description.inverseAction ?? null, redoAction: description.redoAction };
}

function requireRestore(
    action: AppAction | null | undefined,
    label: string
): Extract<AppAction, { type: 'restoreMidiClipNotes' }> {
    if (action?.type !== 'restoreMidiClipNotes') {
        throw new Error(`Expected a restoreMidiClipNotes ${label}`);
    }
    return action;
}

function restorePair(entry: HandlerSessionActionEntry) {
    return {
        inverse: requireRestore(entry.inverseAction, 'inverse').payload,
        redo: requireRestore(entry.redoAction, 'redo').payload,
    };
}

function cloneEntry(entry: HandlerSessionActionEntry): HandlerSessionActionEntry {
    return structuredClone(entry);
}

function entryWith(
    entry: HandlerSessionActionEntry,
    changes: Partial<Pick<HandlerSessionActionEntry, 'action' | 'inverseAction' | 'redoAction'>>
): HandlerSessionActionEntry {
    return { ...entry, ...changes };
}

function withoutRedoAction(entry: HandlerSessionActionEntry): HandlerSessionActionEntry {
    return { action: entry.action, inverseAction: entry.inverseAction };
}

function resetMidiClipTopology(): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: TRACK_ID, kind: 'midi', name: 'Keys' })],
    });
    if (
        addClip({
            id: CLIP_ID,
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            name: 'Melody',
            type: 'midi',
        }) === null
    ) {
        throw new Error('Expected a MIDI clip fixture');
    }
}

function seedMelodyNotes(): void {
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: { [CLIP_ID]: structuredClone(MELODY_NOTES) },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
    resetMidiClipTopology();
    seedMelodyNotes();
});

type SimpleCase = {
    readonly type: string;
    readonly actionForClip: (clipId: string) => AppAction;
    readonly buildEntry: () => HandlerSessionActionEntry;
    readonly validate: (entry: HandlerSessionActionEntry) => boolean;
};

const SIMPLE_CASES: readonly SimpleCase[] = [
    {
        type: 'invertNotes',
        actionForClip: (clipId) => ({ type: 'invertNotes', payload: { clipId } }),
        buildEntry: () => describedEntry(handleInvertNotes, { type: 'invertNotes', payload: { clipId: CLIP_ID } }),
        validate: (entry) => validateWith(handleInvertNotes, entry),
    },
    {
        type: 'retrogradeNotes',
        actionForClip: (clipId) => ({ type: 'retrogradeNotes', payload: { clipId } }),
        buildEntry: () =>
            describedEntry(handleRetrogradeNotes, { type: 'retrogradeNotes', payload: { clipId: CLIP_ID } }),
        validate: (entry) => validateWith(handleRetrogradeNotes, entry),
    },
    {
        type: 'quantizeNotes',
        actionForClip: (clipId) => ({
            type: 'quantizeNotes',
            payload: { clipId, gridSize: 0.25, strength: 1, swing: 0 },
        }),
        buildEntry: () =>
            describedEntry(handleQuantizeNotes, {
                type: 'quantizeNotes',
                payload: { clipId: CLIP_ID, gridSize: 0.25, strength: 1, swing: 0 },
            }),
        validate: (entry) => validateWith(handleQuantizeNotes, entry),
    },
    {
        type: 'quantizeNoteLengths',
        actionForClip: (clipId) => ({
            type: 'quantizeNoteLengths',
            payload: { clipId, gridSize: 0.25 },
        }),
        buildEntry: () =>
            describedEntry(handleQuantizeNoteLengths, {
                type: 'quantizeNoteLengths',
                payload: { clipId: CLIP_ID, gridSize: 0.25 },
            }),
        validate: (entry) => validateWith(handleQuantizeNoteLengths, entry),
    },
    {
        type: 'transposeNotes',
        actionForClip: (clipId) => ({ type: 'transposeNotes', payload: { clipId, semitones: 2 } }),
        buildEntry: () =>
            describedEntry(handleTransposeNotes, {
                type: 'transposeNotes',
                payload: { clipId: CLIP_ID, semitones: 2 },
            }),
        validate: (entry) => validateWith(handleTransposeNotes, entry),
    },
    {
        type: 'scaleAllVelocities',
        actionForClip: (clipId) => ({ type: 'scaleAllVelocities', payload: { clipId, factor: 0.5 } }),
        buildEntry: () =>
            describedEntry(handleScaleAllVelocities, {
                type: 'scaleAllVelocities',
                payload: { clipId: CLIP_ID, factor: 0.5 },
            }),
        validate: (entry) => validateWith(handleScaleAllVelocities, entry),
    },
    {
        type: 'setAllVelocities',
        actionForClip: (clipId) => ({ type: 'setAllVelocities', payload: { clipId, velocity: 77 } }),
        buildEntry: () =>
            describedEntry(handleSetAllVelocities, {
                type: 'setAllVelocities',
                payload: { clipId: CLIP_ID, velocity: 77 },
            }),
        validate: (entry) => validateWith(handleSetAllVelocities, entry),
    },
];

function simpleRefusals(
    candidate: SimpleCase,
    entry: HandlerSessionActionEntry
): Record<string, HandlerSessionActionEntry> {
    let wrongForwardAction: AppAction;
    if (candidate.type === 'invertNotes') {
        wrongForwardAction = { type: 'retrogradeNotes', payload: { clipId: CLIP_ID } };
    } else {
        wrongForwardAction = { type: 'invertNotes', payload: { clipId: CLIP_ID } };
    }
    const wrongForward = entryWith(entry, { action: wrongForwardAction });

    const wrongForwardClip = entryWith(entry, { action: candidate.actionForClip('other-clip') });

    const wrongRestoreClip = cloneEntry(entry);
    const wrongRestoreClipPair = restorePair(wrongRestoreClip);
    wrongRestoreClipPair.inverse.clipId = 'other-clip';
    wrongRestoreClipPair.redo.clipId = 'other-clip';

    const unguarded = cloneEntry(entry);
    const unguardedPair = restorePair(unguarded);
    delete unguardedPair.inverse.noteTransformReplayGuard;
    delete unguardedPair.redo.noteTransformReplayGuard;

    const mismatchedTrack = cloneEntry(entry);
    const mismatchedTrackPair = restorePair(mismatchedTrack);
    mismatchedTrackPair.inverse.noteTransformReplayGuard = {
        ...mismatchedTrackPair.inverse.noteTransformReplayGuard!,
        trackId: 'other-track',
    };

    const frozenGuard = cloneEntry(entry);
    const frozenGuardPair = restorePair(frozenGuard);
    frozenGuardPair.inverse.noteTransformReplayGuard = {
        ...frozenGuardPair.inverse.noteTransformReplayGuard!,
        expectedTrackFrozen: true,
    };
    frozenGuardPair.redo.noteTransformReplayGuard = {
        ...frozenGuardPair.redo.noteTransformReplayGuard!,
        expectedTrackFrozen: true,
    };

    const lockedGuard = cloneEntry(entry);
    const lockedGuardPair = restorePair(lockedGuard);
    lockedGuardPair.inverse.noteTransformReplayGuard = {
        ...lockedGuardPair.inverse.noteTransformReplayGuard!,
        expectedClipLocked: true,
    };
    lockedGuardPair.redo.noteTransformReplayGuard = {
        ...lockedGuardPair.redo.noteTransformReplayGuard!,
        expectedClipLocked: true,
    };

    const unswapped = cloneEntry(entry);
    const unswappedPair = restorePair(unswapped);
    unswappedPair.redo.notes = structuredClone(unswappedPair.inverse.notes);

    const wrongResult = cloneEntry(entry);
    const wrongResultPair = restorePair(wrongResult);
    const tamperedResult = wrongResultPair.inverse.expectedNotes.map((note, index) =>
        index === 0 ? { ...note, velocity: note.velocity < 127 ? note.velocity + 1 : note.velocity - 1 } : note
    );
    wrongResultPair.inverse.expectedNotes = tamperedResult;
    wrongResultPair.redo.notes = structuredClone(tamperedResult);

    const malformedSnapshot = cloneEntry(entry);
    const malformedSnapshotPair = restorePair(malformedSnapshot);
    const firstNote = malformedSnapshotPair.inverse.notes[0];
    if (!firstNote) {
        throw new Error('Expected a source note');
    }
    malformedSnapshotPair.inverse.notes = [firstNote, structuredClone(firstNote)];

    const wrongInverseType = entryWith(entry, {
        inverseAction: { type: 'invertNotes', payload: { clipId: CLIP_ID } },
    });

    const withoutRedo = withoutRedoAction(entry);

    return {
        'a forward action of another type': wrongForward,
        'a forward action for another clip': wrongForwardClip,
        'restores naming another clip': wrongRestoreClip,
        'restores without a replay guard': unguarded,
        'restores guarded for two different tracks': mismatchedTrack,
        'restores guarded for a frozen track': frozenGuard,
        'restores guarded for a locked clip': lockedGuard,
        'a redo that does not swap the inverse': unswapped,
        'a result the transform does not yield': wrongResult,
        'a malformed note snapshot': malformedSnapshot,
        'an undo that is not restoreMidiClipNotes': wrongInverseType,
        'an entry without a redo': withoutRedo,
    };
}

describe.each(SIMPLE_CASES)('$type saved session entries', (candidate) => {
    it('accepts the entry its handler described', () => {
        const entry = candidate.buildEntry();
        expect(restorePair(entry).inverse.expectedNotes).not.toEqual(restorePair(entry).inverse.notes);
        expect(candidate.validate(entry)).toBe(true);
    });

    it('refuses forged and tampered restore pairs', () => {
        const entry = candidate.buildEntry();
        expect(candidate.validate(entry)).toBe(true);

        for (const [reason, forged] of Object.entries(simpleRefusals(candidate, entry))) {
            expect(candidate.validate(forged), reason).toBe(false);
        }
    });
});

describe('quantizeNotes song grid origin (#11425)', () => {
    it('describes, executes, undoes/redoes, and validates quantizeNotes for an off-grid clip at startBeat 5.37', () => {
        const offGridClipId = 'clip-offgrid';
        addClip({
            id: offGridClipId,
            trackId: TRACK_ID,
            startBeat: 5.37,
            endBeat: 9.37,
            name: 'Off-grid',
            type: 'midi',
        });
        const before: MidiClipNoteSnapshot[] = [
            { id: 'n-late', pitch: 60, startBeat: 0.65, duration: 0.5, velocity: 100, channel: 0 },
        ];
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { [offGridClipId]: structuredClone(before) },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const action: Extract<AppAction, { type: 'quantizeNotes' }> = {
            type: 'quantizeNotes',
            payload: { clipId: offGridClipId, gridSize: 0.25, strength: 1, swing: 0 },
        };

        const entry = describedEntry(handleQuantizeNotes, action);
        const pair = restorePair(entry);
        expect(pair.inverse.expectedNotes[0]?.startBeat).toBeCloseTo(0.63, 10);
        expect(validateWith(handleQuantizeNotes, entry)).toBe(true);

        expect(handleQuantizeNotes.execute(action)).toEqual({ status: 'written' });
        expect(midiStore.value?.notesByClipId[offGridClipId]?.[0]?.startBeat).toBeCloseTo(0.63, 10);

        expect(handleRestoreMidiClipNotes.execute(requireRestore(entry.inverseAction, 'inverse'))).toEqual({
            status: 'written',
        });
        expect(midiStore.value?.notesByClipId[offGridClipId]).toEqual(before);

        expect(handleRestoreMidiClipNotes.execute(requireRestore(entry.redoAction, 'redo'))).toEqual({
            status: 'written',
        });
        expect(midiStore.value?.notesByClipId[offGridClipId]?.[0]?.startBeat).toBeCloseTo(0.63, 10);
    });

    it('keeps validating a quantizeNotes entry created at startBeat 5.37 after the clip moves or is removed', () => {
        const offGridClipId = 'clip-offgrid-moved';
        addClip({
            id: offGridClipId,
            trackId: TRACK_ID,
            startBeat: 5.37,
            endBeat: 9.37,
            name: 'Off-grid',
            type: 'midi',
        });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                [CLIP_ID]: structuredClone(MELODY_NOTES),
                [offGridClipId]: [
                    { id: 'n-late', pitch: 60, startBeat: 0.65, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const entry = describedEntry(handleQuantizeNotes, {
            type: 'quantizeNotes',
            payload: { clipId: offGridClipId, gridSize: 0.25, strength: 1, swing: 0 },
        });
        expect(restorePair(entry).inverse.noteTransformReplayGuard?.expectedGridOriginBeat).toBe(5.37);

        // Move the clip away in trackStore.
        const movedTrack = {
            ...trackStore.value!.tracks[0]!,
            clips: trackStore.value!.tracks[0]!.clips.map((clip) =>
                clip.id === offGridClipId ? { ...clip, startBeat: 8, endBeat: 12 } : clip
            ),
        };
        setTrackStoreState({ ...defaultTrackState, tracks: [movedTrack] });
        expect(validateWith(handleQuantizeNotes, entry)).toBe(true);

        // Remove the clip from trackStore entirely.
        setTrackStoreState({ ...defaultTrackState, tracks: [] });
        expect(validateWith(handleQuantizeNotes, entry)).toBe(true);
    });

    it('refuses quantizeNotes entries whose expectedGridOriginBeat is mismatched or non-finite', () => {
        const offGridClipId = 'clip-offgrid-tamper';
        addClip({
            id: offGridClipId,
            trackId: TRACK_ID,
            startBeat: 5.37,
            endBeat: 9.37,
            name: 'Off-grid',
            type: 'midi',
        });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                [CLIP_ID]: structuredClone(MELODY_NOTES),
                [offGridClipId]: [
                    { id: 'n-late', pitch: 60, startBeat: 0.65, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const entry = describedEntry(handleQuantizeNotes, {
            type: 'quantizeNotes',
            payload: { clipId: offGridClipId, gridSize: 0.25, strength: 1, swing: 0 },
        });

        const mismatched = cloneEntry(entry);
        restorePair(mismatched).redo.noteTransformReplayGuard!.expectedGridOriginBeat = 8;
        expect(validateWith(handleQuantizeNotes, mismatched)).toBe(false);

        const nonFinite = cloneEntry(entry);
        restorePair(nonFinite).inverse.noteTransformReplayGuard!.expectedGridOriginBeat = Number.NaN;
        restorePair(nonFinite).redo.noteTransformReplayGuard!.expectedGridOriginBeat = Number.NaN;
        expect(validateWith(handleQuantizeNotes, nonFinite)).toBe(false);

        const infiniteEntry = describedEntry(handleQuantizeNotes, {
            type: 'quantizeNotes',
            payload: { clipId: CLIP_ID, gridSize: 0.25, strength: 1, swing: 0 },
        });
        restorePair(infiniteEntry).inverse.noteTransformReplayGuard!.expectedGridOriginBeat = Number.POSITIVE_INFINITY;
        restorePair(infiniteEntry).redo.noteTransformReplayGuard!.expectedGridOriginBeat = Number.POSITIVE_INFINITY;
        expect(validateWith(handleQuantizeNotes, infiniteEntry)).toBe(false);
    });
});

const OVERLAP_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'overlap-a', pitch: 60, startBeat: 0, duration: 1.04, velocity: 100, channel: 0 },
    { id: 'overlap-b', pitch: 60, startBeat: 1, duration: 1, velocity: 96, channel: 0 },
];

function overlapAction(
    overrides: Partial<Extract<AppAction, { type: 'removeShortMidiOverlaps' }>['payload']> = {}
): Extract<AppAction, { type: 'removeShortMidiOverlaps' }> {
    return {
        type: 'removeShortMidiOverlaps',
        payload: {
            clipId: CLIP_ID,
            maximumOverlapMs: 30,
            expectedTempo: 120,
            expectedTrackId: TRACK_ID,
            trackName: 'Keys',
            expectedTrackFrozen: false,
            clipName: 'Melody',
            expectedClipLocked: false,
            expectedNotes: structuredClone(OVERLAP_NOTES),
            ...overrides,
        },
    };
}

function describedOverlapEntry(
    action: Extract<AppAction, { type: 'removeShortMidiOverlaps' }> = overlapAction()
): HandlerSessionActionEntry {
    return describedEntry(handleRemoveShortMidiOverlaps, action);
}

describe('removeShortMidiOverlaps saved session entries', () => {
    it('accepts the guarded expected-to-shortened pair its handler described', () => {
        const entry = describedOverlapEntry();
        const pair = restorePair(entry);
        expect(pair.inverse.expectedNotes[0]?.duration).toBe(1);
        expect(validateWith(handleRemoveShortMidiOverlaps, entry)).toBe(true);
    });

    it('refuses forged and tampered restore pairs', () => {
        const entry = describedOverlapEntry();
        const validate = (candidate: HandlerSessionActionEntry): boolean =>
            validateWith(handleRemoveShortMidiOverlaps, candidate);

        const wrongForward = entryWith(entry, {
            action: { type: 'invertNotes', payload: { clipId: CLIP_ID } },
        });

        const wrongRestoreClip = cloneEntry(entry);
        const wrongRestoreClipPair = restorePair(wrongRestoreClip);
        wrongRestoreClipPair.inverse.clipId = 'other-clip';
        wrongRestoreClipPair.redo.clipId = 'other-clip';

        const unguarded = cloneEntry(entry);
        const unguardedPair = restorePair(unguarded);
        delete unguardedPair.inverse.noteTransformReplayGuard;
        delete unguardedPair.redo.noteTransformReplayGuard;

        const missingExpectedTempo = cloneEntry(entry);
        const missingExpectedTempoPair = restorePair(missingExpectedTempo);
        delete missingExpectedTempoPair.inverse.noteTransformReplayGuard?.expectedTempo;
        delete missingExpectedTempoPair.redo.noteTransformReplayGuard?.expectedTempo;

        const staleExpectedTempo = cloneEntry(entry);
        const staleExpectedTempoPair = restorePair(staleExpectedTempo);
        if (
            !staleExpectedTempoPair.inverse.noteTransformReplayGuard ||
            !staleExpectedTempoPair.redo.noteTransformReplayGuard
        ) {
            throw new Error('Expected overlap replay guards');
        }
        staleExpectedTempoPair.inverse.noteTransformReplayGuard.expectedTempo = 90;
        staleExpectedTempoPair.redo.noteTransformReplayGuard.expectedTempo = 90;

        const foreignTrack = cloneEntry(entry);
        const foreignTrackPair = restorePair(foreignTrack);
        if (!foreignTrackPair.inverse.noteTransformReplayGuard || !foreignTrackPair.redo.noteTransformReplayGuard) {
            throw new Error('Expected overlap replay guards');
        }
        foreignTrackPair.inverse.noteTransformReplayGuard = {
            ...foreignTrackPair.inverse.noteTransformReplayGuard,
            trackId: 'other-track',
        };
        foreignTrackPair.redo.noteTransformReplayGuard = {
            ...foreignTrackPair.redo.noteTransformReplayGuard,
            trackId: 'other-track',
        };

        const frozenGuard = cloneEntry(entry);
        const frozenGuardPair = restorePair(frozenGuard);
        if (!frozenGuardPair.inverse.noteTransformReplayGuard || !frozenGuardPair.redo.noteTransformReplayGuard) {
            throw new Error('Expected overlap replay guards');
        }
        frozenGuardPair.inverse.noteTransformReplayGuard = {
            ...frozenGuardPair.inverse.noteTransformReplayGuard,
            expectedTrackFrozen: true,
        };
        frozenGuardPair.redo.noteTransformReplayGuard = {
            ...frozenGuardPair.redo.noteTransformReplayGuard,
            expectedTrackFrozen: true,
        };

        const unswapped = cloneEntry(entry);
        const unswappedPair = restorePair(unswapped);
        unswappedPair.redo.notes = structuredClone(unswappedPair.inverse.notes);

        const wrongResult = cloneEntry(entry);
        const wrongResultPair = restorePair(wrongResult);
        const firstResult = wrongResultPair.inverse.expectedNotes[0];
        if (!firstResult) {
            throw new Error('Expected a shortened note');
        }
        const tamperedResult = [{ ...firstResult, duration: 0.9 }, ...wrongResultPair.inverse.expectedNotes.slice(1)];
        wrongResultPair.inverse.expectedNotes = tamperedResult;
        wrongResultPair.redo.notes = structuredClone(tamperedResult);

        const wrongOverlapPolicy = entryWith(entry, {
            action: overlapAction({ maximumOverlapMs: 10 }),
        });

        const firstStaleSource = OVERLAP_NOTES[0];
        if (!firstStaleSource) {
            throw new Error('Expected an overlap source note');
        }
        const staleForwardNotes = entryWith(entry, {
            action: overlapAction({
                expectedNotes: [{ ...firstStaleSource, duration: 1.05 }, ...structuredClone(OVERLAP_NOTES.slice(1))],
            }),
        });

        const malformedSnapshot = cloneEntry(entry);
        const malformedSnapshotPair = restorePair(malformedSnapshot);
        const firstSourceNote = malformedSnapshotPair.inverse.notes[0];
        if (!firstSourceNote) {
            throw new Error('Expected a source note');
        }
        malformedSnapshotPair.inverse.expectedNotes = [firstSourceNote, structuredClone(firstSourceNote)];

        const firstMalformedSource = OVERLAP_NOTES[0];
        if (!firstMalformedSource) {
            throw new Error('Expected an overlap source note');
        }
        const malformedForward = entryWith(entry, {
            action: overlapAction({
                expectedNotes: [firstMalformedSource, structuredClone(firstMalformedSource)],
            }),
        });

        const refused: Record<string, HandlerSessionActionEntry> = {
            'a forward action of another type': wrongForward,
            'restores naming another clip': wrongRestoreClip,
            'restores without a replay guard': unguarded,
            'guards without the forward expected tempo': missingExpectedTempo,
            'guards with a stale expected tempo': staleExpectedTempo,
            'guards for a foreign track': foreignTrack,
            'guards for a frozen track': frozenGuard,
            'a redo that does not swap the inverse': unswapped,
            'a result the overlap policy does not yield': wrongResult,
            'a forward payload with another overlap policy': wrongOverlapPolicy,
            'a forward payload whose expectations are stale': staleForwardNotes,
            'a malformed restored note snapshot': malformedSnapshot,
            'a forward payload with a malformed snapshot': malformedForward,
        };

        expect(validate(entry)).toBe(true);
        for (const [reason, forged] of Object.entries(refused)) {
            expect(validate(forged), reason).toBe(false);
        }
    });

    it('refuses a forward payload whose eligibility flags are not writable', () => {
        for (const flags of [{ expectedTrackFrozen: true }, { expectedClipLocked: true }]) {
            const entry = describedOverlapEntry(overlapAction(flags));
            expect(validateWith(handleRemoveShortMidiOverlaps, entry), JSON.stringify(flags)).toBe(false);
        }
    });
});

const SOURCE_ARTICULATION_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'source-note', pitch: 60, startBeat: 0, duration: 1, velocity: 96, articulation: 'staccato', channel: 0 },
];
const TARGET_ARTICULATION_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'target-note', pitch: 60, startBeat: 0, duration: 1, velocity: 96, articulation: 'legato', channel: 0 },
];

function copyArticulationsAction(
    overrides: Partial<Extract<AppAction, { type: 'copyMidiArticulations' }>['payload']> = {}
): Extract<AppAction, { type: 'copyMidiArticulations' }> {
    return {
        type: 'copyMidiArticulations',
        payload: {
            trackId: TRACK_ID,
            sourceClipId: CLIP_ID,
            targetClipId: TARGET_CLIP_ID,
            notePairs: [{ sourceNoteId: 'source-note', targetNoteId: 'target-note' }],
            expectedSourceNotes: structuredClone(SOURCE_ARTICULATION_NOTES),
            expectedTargetNotes: structuredClone(TARGET_ARTICULATION_NOTES),
            expectedTrackFrozen: false,
            expectedSourceClipLocked: false,
            expectedTargetClipLocked: false,
            ...overrides,
        },
    };
}

function describedCopyEntry(
    action: Extract<AppAction, { type: 'copyMidiArticulations' }> = copyArticulationsAction()
): HandlerSessionActionEntry {
    return describedEntry(handleCopyMidiArticulations, action);
}

describe('copyMidiArticulations saved session entries', () => {
    it('accepts the articulation swap its handler described', () => {
        const entry = describedCopyEntry();
        const pair = restorePair(entry);
        expect(pair.inverse.expectedNotes[0]?.articulation).toBe('staccato');
        expect(validateWith(handleCopyMidiArticulations, entry)).toBe(true);
    });

    it('refuses forged and tampered restore pairs and guards', () => {
        const entry = describedCopyEntry();
        const validate = (candidate: HandlerSessionActionEntry): boolean =>
            validateWith(handleCopyMidiArticulations, candidate);

        const wrongForward = entryWith(entry, {
            action: { type: 'invertNotes', payload: { clipId: TARGET_CLIP_ID } },
        });

        const wrongForwardTarget = entryWith(entry, {
            action: copyArticulationsAction({ targetClipId: 'other-target' }),
        });

        const wrongRestoreClip = cloneEntry(entry);
        const wrongRestoreClipPair = restorePair(wrongRestoreClip);
        wrongRestoreClipPair.inverse.clipId = 'other-target';
        wrongRestoreClipPair.redo.clipId = 'other-target';

        const unguarded = cloneEntry(entry);
        const unguardedPair = restorePair(unguarded);
        delete unguardedPair.inverse.articulationReplayGuard;
        delete unguardedPair.redo.articulationReplayGuard;

        const transformGuardInstead = cloneEntry(entry);
        const transformGuardInsteadPair = restorePair(transformGuardInstead);
        delete transformGuardInsteadPair.inverse.articulationReplayGuard;
        delete transformGuardInsteadPair.redo.articulationReplayGuard;
        for (const payload of [transformGuardInsteadPair.inverse, transformGuardInsteadPair.redo]) {
            payload.noteTransformReplayGuard = {
                trackId: TRACK_ID,
                expectedTrackFrozen: false,
                expectedClipLocked: false,
            };
        }

        const foreignTrack = cloneEntry(entry);
        const foreignTrackPair = restorePair(foreignTrack);
        if (!foreignTrackPair.inverse.articulationReplayGuard || !foreignTrackPair.redo.articulationReplayGuard) {
            throw new Error('Expected articulation replay guards');
        }
        foreignTrackPair.inverse.articulationReplayGuard = {
            ...foreignTrackPair.inverse.articulationReplayGuard,
            trackId: 'other-track',
        };
        foreignTrackPair.redo.articulationReplayGuard = {
            ...foreignTrackPair.redo.articulationReplayGuard,
            trackId: 'other-track',
        };

        const foreignSource = cloneEntry(entry);
        const foreignSourcePair = restorePair(foreignSource);
        if (!foreignSourcePair.inverse.articulationReplayGuard || !foreignSourcePair.redo.articulationReplayGuard) {
            throw new Error('Expected articulation replay guards');
        }
        foreignSourcePair.inverse.articulationReplayGuard = {
            ...foreignSourcePair.inverse.articulationReplayGuard,
            sourceClipId: 'other-source',
        };
        foreignSourcePair.redo.articulationReplayGuard = {
            ...foreignSourcePair.redo.articulationReplayGuard,
            sourceClipId: 'other-source',
        };

        const staleSourceSnapshot = cloneEntry(entry);
        const staleSourceSnapshotPair = restorePair(staleSourceSnapshot);
        if (
            !staleSourceSnapshotPair.inverse.articulationReplayGuard ||
            !staleSourceSnapshotPair.redo.articulationReplayGuard
        ) {
            throw new Error('Expected articulation replay guards');
        }
        staleSourceSnapshotPair.inverse.articulationReplayGuard = {
            ...staleSourceSnapshotPair.inverse.articulationReplayGuard,
            expectedSourceNotes: structuredClone(TARGET_ARTICULATION_NOTES),
        };
        staleSourceSnapshotPair.redo.articulationReplayGuard = {
            ...staleSourceSnapshotPair.redo.articulationReplayGuard,
            expectedSourceNotes: structuredClone(TARGET_ARTICULATION_NOTES),
        };

        const frozenGuard = cloneEntry(entry);
        const frozenGuardPair = restorePair(frozenGuard);
        if (!frozenGuardPair.inverse.articulationReplayGuard || !frozenGuardPair.redo.articulationReplayGuard) {
            throw new Error('Expected articulation replay guards');
        }
        frozenGuardPair.inverse.articulationReplayGuard = {
            ...frozenGuardPair.inverse.articulationReplayGuard,
            expectedTrackFrozen: true,
        };
        frozenGuardPair.redo.articulationReplayGuard = {
            ...frozenGuardPair.redo.articulationReplayGuard,
            expectedTrackFrozen: true,
        };

        const unswapped = cloneEntry(entry);
        const unswappedPair = restorePair(unswapped);
        unswappedPair.redo.notes = structuredClone(unswappedPair.inverse.notes);

        const wrongResult = cloneEntry(entry);
        const wrongResultPair = restorePair(wrongResult);
        const firstResult = wrongResultPair.inverse.expectedNotes[0];
        if (!firstResult) {
            throw new Error('Expected a copied target note');
        }
        const tamperedResult = [{ ...firstResult, articulation: 'tenuto' }];
        wrongResultPair.inverse.expectedNotes = tamperedResult;
        wrongResultPair.redo.notes = structuredClone(tamperedResult);

        const firstTarget = TARGET_ARTICULATION_NOTES[0];
        if (!firstTarget) {
            throw new Error('Expected a target note');
        }
        const staleForwardTarget = entryWith(entry, {
            action: copyArticulationsAction({
                expectedTargetNotes: [{ ...firstTarget, articulation: 'tenuto' }],
            }),
        });

        const badNotePairs = entryWith(entry, { action: copyArticulationsAction({ notePairs: [] }) });

        const malformedRestoreSnapshot = cloneEntry(entry);
        const malformedRestoreSnapshotPair = restorePair(malformedRestoreSnapshot);
        const firstRestored = malformedRestoreSnapshotPair.inverse.notes[0];
        if (!firstRestored) {
            throw new Error('Expected a restored note');
        }
        malformedRestoreSnapshotPair.inverse.notes = [firstRestored, structuredClone(firstRestored)];

        const firstSource = SOURCE_ARTICULATION_NOTES[0];
        if (!firstSource) {
            throw new Error('Expected a source note');
        }
        const malformedForwardSnapshot = entryWith(entry, {
            action: copyArticulationsAction({
                expectedSourceNotes: [{ ...firstSource, id: '' }],
            }),
        });

        const refused: Record<string, HandlerSessionActionEntry> = {
            'a forward action of another type': wrongForward,
            'a forward action for another target clip': wrongForwardTarget,
            'restores naming another target clip': wrongRestoreClip,
            'restores without an articulation guard': unguarded,
            'restores carrying a transform guard instead of an articulation guard': transformGuardInstead,
            'guards for a foreign track': foreignTrack,
            'guards for a foreign source clip': foreignSource,
            'guards carrying stale source notes': staleSourceSnapshot,
            'guards for a frozen track': frozenGuard,
            'a redo that does not swap the inverse': unswapped,
            'a result the articulation copy does not yield': wrongResult,
            'a forward payload whose target snapshot is stale': staleForwardTarget,
            'a forward payload whose note pairs do not copy anything': badNotePairs,
            'a malformed restored note snapshot': malformedRestoreSnapshot,
            'a forward payload with a malformed snapshot': malformedForwardSnapshot,
        };

        expect(validate(entry)).toBe(true);
        for (const [reason, forged] of Object.entries(refused)) {
            expect(validate(forged), reason).toBe(false);
        }
    });

    it('refuses a forward payload whose eligibility flags are not writable', () => {
        for (const flags of [
            { expectedTrackFrozen: true },
            { expectedSourceClipLocked: true },
            { expectedTargetClipLocked: true },
        ]) {
            const entry = describedCopyEntry(copyArticulationsAction(flags));
            expect(validateWith(handleCopyMidiArticulations, entry), JSON.stringify(flags)).toBe(false);
        }
    });
});
