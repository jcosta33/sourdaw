import { describe, expect, it } from 'vitest';

import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { projectSyncopatedArpeggio } from '#/modules/MIDI/useCases';
import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { handleArpeggiate } from '../handleArpeggiate';

const CLIP_ID = 'clip-chords';
const TRACK_ID = 'track-chords';

const SOURCE_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'source-low', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 },
    { id: 'source-high', pitch: 64, startBeat: 0, duration: 2, velocity: 90, channel: 0 },
];
const arpeggioProjection = projectSyncopatedArpeggio({ notes: SOURCE_NOTES });
if (arpeggioProjection === null) {
    throw new Error('Expected the arpeggio fixture to project');
}
const ADDED_NOTES: MidiClipNoteSnapshot[] = arpeggioProjection.addedNotes.map((note, index) => ({
    id: `arp-${String(index)}`,
    ...note,
}));

type ArpeggiateAction = Extract<AppAction, { type: 'arpeggiate' }>;
type OptionalGuardKey =
    | 'expectedTrackId'
    | 'trackName'
    | 'expectedTrackFrozen'
    | 'clipName'
    | 'expectedClipLocked'
    | 'expectedNotes'
    | 'addedNotes';

function arpeggiateAction(overrides: Partial<ArpeggiateAction['payload']> = {}): ArpeggiateAction {
    return {
        type: 'arpeggiate',
        payload: {
            clipId: CLIP_ID,
            pattern: 'up',
            rate: 8,
            octaves: 1,
            gate: 50,
            expectedTrackId: TRACK_ID,
            trackName: 'Chords',
            expectedTrackFrozen: false,
            clipName: 'Chords Phrase',
            expectedClipLocked: false,
            expectedNotes: structuredClone(SOURCE_NOTES),
            addedNotes: structuredClone(ADDED_NOTES),
            ...overrides,
        },
    };
}

function actionWithout(key: OptionalGuardKey): ArpeggiateAction {
    const action = arpeggiateAction();
    delete action.payload[key];
    return action;
}

function validateWith(entry: HandlerSessionActionEntry): boolean {
    const validate = handleArpeggiate.validateSessionEntry;
    if (!validate) {
        throw new Error('Expected handleArpeggiate to validate its saved session entries');
    }
    return validate(entry);
}

function describedEntry(action: ArpeggiateAction = arpeggiateAction()): HandlerSessionActionEntry {
    const description: HandlerDescribeResult = handleArpeggiate.describe(action);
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

describe('arpeggiate saved session entries', () => {
    it('accepts the guarded expected-to-expected-plus-added pair its handler described', () => {
        const entry = describedEntry();
        const pair = restorePair(entry);
        expect(pair.inverse.notes).toEqual(SOURCE_NOTES);
        expect(pair.inverse.expectedNotes).toEqual([...SOURCE_NOTES, ...ADDED_NOTES]);
        expect(pair.redo.notes).toEqual([...SOURCE_NOTES, ...ADDED_NOTES]);
        expect(pair.redo.expectedNotes).toEqual(SOURCE_NOTES);
        expect(validateWith(entry)).toBe(true);
    });

    it('accepts the inverse-less entry an older session saved, but never one restore leg of it', () => {
        const action: ArpeggiateAction = {
            type: 'arpeggiate',
            payload: { clipId: CLIP_ID, pattern: 'up' },
        };
        const description = handleArpeggiate.describe(action);
        expect(description.inverseAction).toBeUndefined();
        expect(description.redoAction).toBeUndefined();
        const legacy: HandlerSessionActionEntry = {
            action,
            inverseAction: description.inverseAction ?? null,
            redoAction: description.redoAction,
        };
        expect(validateWith(legacy)).toBe(true);

        const guarded = describedEntry();
        expect(validateWith({ ...legacy, inverseAction: guarded.inverseAction })).toBe(false);
        expect(validateWith({ ...legacy, redoAction: guarded.redoAction })).toBe(false);
    });

    it('refuses added notes that do not match the syncopated projection when both restore legs agree', () => {
        const firstAdded = ADDED_NOTES[0];
        if (!firstAdded) {
            throw new Error('Expected arpeggio fixture added notes');
        }
        const forged = describedEntry(
            arpeggiateAction({
                addedNotes: [{ ...firstAdded, pitch: 127 }, ...ADDED_NOTES.slice(1)],
            })
        );
        expect(validateWith(forged)).toBe(false);
    });

    it('refuses source notes the syncopated projection cannot produce', () => {
        const firstSource = SOURCE_NOTES[0];
        if (!firstSource) {
            throw new Error('Expected an arpeggio fixture source note');
        }
        const forged = describedEntry(arpeggiateAction({ expectedNotes: [firstSource] }));
        expect(validateWith(forged)).toBe(false);
    });

    it('refuses forged and tampered restore pairs and guards', () => {
        const entry = describedEntry();
        const firstSource = SOURCE_NOTES[0];
        const firstAdded = ADDED_NOTES[0];
        if (!firstSource || !firstAdded) {
            throw new Error('Expected arpeggio fixture notes');
        }

        const wrongForward = entryWith(entry, {
            action: { type: 'invertNotes', payload: { clipId: CLIP_ID } },
        });

        const unguarded = entryWith(entry, {
            action: { type: 'arpeggiate', payload: { clipId: CLIP_ID, pattern: 'up' } },
        });

        const partialWithoutAdded = entryWith(entry, { action: actionWithout('addedNotes') });

        const partialWithoutExpected = entryWith(entry, { action: actionWithout('expectedNotes') });

        const partialWithoutTrackName = entryWith(entry, { action: actionWithout('trackName') });

        const wrongForwardClip = entryWith(entry, { action: arpeggiateAction({ clipId: 'other-clip' }) });

        const wrongRestoreClip = cloneEntry(entry);
        const wrongRestoreClipPair = restorePair(wrongRestoreClip);
        wrongRestoreClipPair.inverse.clipId = 'other-clip';
        wrongRestoreClipPair.redo.clipId = 'other-clip';

        const unguardedRestore = cloneEntry(entry);
        const unguardedRestorePair = restorePair(unguardedRestore);
        delete unguardedRestorePair.inverse.noteTransformReplayGuard;
        delete unguardedRestorePair.redo.noteTransformReplayGuard;

        const foreignTrack = cloneEntry(entry);
        const foreignTrackPair = restorePair(foreignTrack);
        if (!foreignTrackPair.inverse.noteTransformReplayGuard || !foreignTrackPair.redo.noteTransformReplayGuard) {
            throw new Error('Expected arpeggio replay guards');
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
            throw new Error('Expected arpeggio replay guards');
        }
        frozenGuardPair.inverse.noteTransformReplayGuard = {
            ...frozenGuardPair.inverse.noteTransformReplayGuard,
            expectedTrackFrozen: true,
        };
        frozenGuardPair.redo.noteTransformReplayGuard = {
            ...frozenGuardPair.redo.noteTransformReplayGuard,
            expectedTrackFrozen: true,
        };

        const foreignExpectedTempo = cloneEntry(entry);
        const foreignExpectedTempoPair = restorePair(foreignExpectedTempo);
        if (
            !foreignExpectedTempoPair.inverse.noteTransformReplayGuard ||
            !foreignExpectedTempoPair.redo.noteTransformReplayGuard
        ) {
            throw new Error('Expected arpeggio replay guards');
        }
        const tempoGuard = { ...foreignExpectedTempoPair.inverse.noteTransformReplayGuard, expectedTempo: 120 };
        foreignExpectedTempoPair.inverse.noteTransformReplayGuard = tempoGuard;
        foreignExpectedTempoPair.redo.noteTransformReplayGuard = structuredClone(tempoGuard);

        const foreignSourceClip = cloneEntry(entry);
        const foreignSourceClipPair = restorePair(foreignSourceClip);
        if (
            !foreignSourceClipPair.inverse.noteTransformReplayGuard ||
            !foreignSourceClipPair.redo.noteTransformReplayGuard
        ) {
            throw new Error('Expected arpeggio replay guards');
        }
        const sourceGuard = {
            ...foreignSourceClipPair.inverse.noteTransformReplayGuard,
            sourceClipId: 'other-source',
        };
        foreignSourceClipPair.inverse.noteTransformReplayGuard = sourceGuard;
        foreignSourceClipPair.redo.noteTransformReplayGuard = structuredClone(sourceGuard);

        const unswapped = cloneEntry(entry);
        const unswappedPair = restorePair(unswapped);
        unswappedPair.redo.notes = structuredClone(unswappedPair.inverse.notes);

        const missingAddedResult = cloneEntry(entry);
        const missingAddedResultPair = restorePair(missingAddedResult);
        missingAddedResultPair.inverse.expectedNotes = structuredClone(SOURCE_NOTES);
        missingAddedResultPair.redo.notes = structuredClone(SOURCE_NOTES);

        const wrongInverseNotes = cloneEntry(entry);
        const wrongInverseNotesPair = restorePair(wrongInverseNotes);
        wrongInverseNotesPair.inverse.notes = structuredClone(wrongInverseNotesPair.inverse.expectedNotes);

        const malformedRestoreSnapshot = cloneEntry(entry);
        const malformedRestoreSnapshotPair = restorePair(malformedRestoreSnapshot);
        malformedRestoreSnapshotPair.inverse.expectedNotes = [firstSource, structuredClone(firstSource)];

        const malformedForwardExpected = entryWith(entry, {
            action: arpeggiateAction({
                expectedNotes: [firstSource, structuredClone(firstSource)],
            }),
        });

        const malformedForwardAdded = entryWith(entry, {
            action: arpeggiateAction({
                addedNotes: [{ ...firstAdded, id: '' }],
            }),
        });

        const staleForwardAdded = entryWith(entry, {
            action: arpeggiateAction({
                addedNotes: [...structuredClone(ADDED_NOTES), { ...firstAdded, id: 'arp-extra', startBeat: 1.25 }],
            }),
        });

        const wrongInverseType = entryWith(entry, {
            inverseAction: { type: 'invertNotes', payload: { clipId: CLIP_ID } },
        });

        const withoutRedo = withoutRedoAction(entry);

        const refused: Record<string, HandlerSessionActionEntry> = {
            'a forward action of another type': wrongForward,
            'an unguarded action paired with a guarded restore': unguarded,
            'a partially guarded action without added notes': partialWithoutAdded,
            'a partially guarded action without expected notes': partialWithoutExpected,
            'a partially guarded action without a track name': partialWithoutTrackName,
            'a forward action for another clip': wrongForwardClip,
            'restores naming another clip': wrongRestoreClip,
            'restores without a replay guard': unguardedRestore,
            'guards for a foreign track': foreignTrack,
            'guards for a frozen track': frozenGuard,
            'guards carrying a foreign expected tempo': foreignExpectedTempo,
            'guards carrying a foreign source clip': foreignSourceClip,
            'a redo that does not swap the inverse': unswapped,
            'a restore that drops the added notes': missingAddedResult,
            'an inverse that does not restore the expected notes': wrongInverseNotes,
            'a malformed restored note snapshot': malformedRestoreSnapshot,
            'a forward payload with a malformed expected snapshot': malformedForwardExpected,
            'a forward payload with a malformed added snapshot': malformedForwardAdded,
            'a forward payload whose added notes are stale': staleForwardAdded,
            'an undo that is not restoreMidiClipNotes': wrongInverseType,
            'an entry without a redo': withoutRedo,
        };

        expect(validateWith(entry)).toBe(true);
        for (const [reason, forged] of Object.entries(refused)) {
            expect(validateWith(forged), reason).toBe(false);
        }
    });

    it('refuses a forward payload whose eligibility flags are not writable', () => {
        for (const flags of [{ expectedTrackFrozen: true }, { expectedClipLocked: true }]) {
            const entry = describedEntry(arpeggiateAction(flags));
            expect(validateWith(entry), JSON.stringify(flags)).toBe(false);
        }
    });
});

const DIRECT_CLIP_ID = 'clip-direct';

function directEntry(
    pattern: 'up' | 'random',
    resultPitches: readonly number[],
    duration = 0.25
): HandlerSessionActionEntry {
    const replayGuard = { trackId: TRACK_ID, expectedTrackFrozen: false, expectedClipLocked: false };
    const result: MidiClipNoteSnapshot[] = resultPitches.map((pitch, index) => ({
        id: `arp-${String(index)}`,
        pitch,
        startBeat: index * 0.5,
        duration,
        velocity: 100,
    }));
    const restore = (notes: MidiClipNoteSnapshot[], expectedNotes: MidiClipNoteSnapshot[]): AppAction => ({
        type: 'restoreMidiClipNotes',
        payload: {
            clipId: DIRECT_CLIP_ID,
            notes: structuredClone(notes),
            expectedNotes: structuredClone(expectedNotes),
            noteTransformReplayGuard: structuredClone(replayGuard),
        },
    });
    return {
        action: { type: 'arpeggiate', payload: { clipId: DIRECT_CLIP_ID, pattern, rate: 8, gate: 50 } },
        inverseAction: restore(SOURCE_NOTES, result),
        redoAction: restore(result, SOURCE_NOTES),
    };
}

describe('direct arpeggiate saved session entries', () => {
    it.each([
        ['up', [60, 64, 60, 64]],
        ['random', [64, 60, 64, 60]],
    ] as const)('accepts the "%s" restore pair of a direct arpeggio', (pattern, pitches) => {
        expect(validateWith(directEntry(pattern, pitches))).toBe(true);
    });

    it('refuses a tampered result, a forged guard, a non-swapped redo and a single leg', () => {
        const entry = directEntry('up', [60, 64, 60, 64]);

        const tampered = directEntry('up', [60, 64, 60, 127]);

        const forgedGuard = cloneEntry(entry);
        const forgedPair = restorePair(forgedGuard);
        forgedPair.inverse.noteTransformReplayGuard = {
            trackId: TRACK_ID,
            expectedTrackFrozen: true,
            expectedClipLocked: false,
        };
        forgedPair.redo.noteTransformReplayGuard = structuredClone(forgedPair.inverse.noteTransformReplayGuard);

        const unswapped = cloneEntry(entry);
        const unswappedPair = restorePair(unswapped);
        unswappedPair.redo.notes = structuredClone(unswappedPair.inverse.notes);

        const unknownPattern = entryWith(entry, {
            action: { type: 'arpeggiate', payload: { clipId: DIRECT_CLIP_ID, pattern: 'sideways' } },
        });

        const refused: Record<string, HandlerSessionActionEntry> = {
            'a result that is no arpeggio of the source': tampered,
            'a guard for a frozen track': forgedGuard,
            'a redo that does not swap the inverse': unswapped,
            'a pattern the handler does not know': unknownPattern,
            'an inverse without a redo': withoutRedoAction(entry),
            'a redo without an inverse': entryWith(entry, { inverseAction: null }),
        };

        expect(validateWith(entry)).toBe(true);
        for (const [reason, forged] of Object.entries(refused)) {
            expect(validateWith(forged), reason).toBe(false);
        }
    });
});

describe('direct arpeggiate settings out of range', () => {
    // Each stored result is what the out-of-range setting would produce, so only the range refuses it.
    it.each([
        ['octaves', 0, [60, 64, 60, 64], 0.25],
        ['octaves', 1.5, [60, 64, 72, 76], 0.25],
        ['octaves', 5, [60, 64, 72, 76], 0.25],
        ['octaves', 1e8, [60, 64, 72, 76], 0.25],
        ['gate', 0, [60, 64, 60, 64], 0],
        ['gate', 101, [60, 64, 60, 64], 0.505],
        ['gate', Number.NaN, [60, 64, 60, 64], 0.25],
    ] as const)(
        'refuses a saved entry with %s of %s',
        (setting, value, pitches, duration) => {
            const entry = directEntry('up', pitches, duration);
            const action: ArpeggiateAction = {
                type: 'arpeggiate',
                payload: { clipId: DIRECT_CLIP_ID, pattern: 'up', rate: 8, gate: 50, [setting]: value },
            };

            expect(validateWith(entryWith(entry, { action }))).toBe(false);
        },
        60000
    );
});
