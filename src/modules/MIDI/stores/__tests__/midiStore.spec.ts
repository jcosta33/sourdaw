import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';

import { shouldPlayMidiEvent } from '../../useCases/shouldPlayMidiEvent';
import {
    defaultMidiStoreState,
    isValidMidiProbabilitySeed,
    LEGACY_MIDI_PROBABILITY_SEED,
    midiStore,
    sanitizeMidiStoreState,
    type MidiStoreState,
} from '../midiStore';

type TestDoc = {
    [key: string]: unknown;
};

type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

const fake_doc: TestDoc = {};
let mutation_count = 0;

function clear_fake_doc(): void {
    for (const key of Object.keys(fake_doc)) {
        delete fake_doc[key];
    }
}

function configure_fake_crdt_port(): void {
    const port: TestPort = {
        getDoc: () => fake_doc,
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            mutation_count += 1;
            changeFn(fake_doc);
        },
    };

    configureAutomergeStoragePort(port);
}

function require_midi_state(): MidiStoreState {
    const state = midiStore.value;
    if (state === null) {
        throw new Error('Expected concrete MIDI store state');
    }
    return state;
}

async function flush_pending_frame(): Promise<void> {
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
            resolve();
        });
    });
}

describe('midiStore', () => {
    beforeEach(async () => {
        configureAutomergeStoragePort(null);
        midiStore.set(defaultMidiStoreState);
        await flush_pending_frame();
        clear_fake_doc();
        mutation_count = 0;
        configure_fake_crdt_port();
    });

    afterEach(() => {
        configureAutomergeStoragePort(null);
    });

    it('should sanitize malformed CRDT hydration to an empty MIDI store without throwing', () => {
        fake_doc.midi = { notesByClipId: 'not-a-map', ccByClipId: 'not-a-map', pitchBendByClipId: 'not-a-map' };

        expect(() => {
            midiStore.hydrate();
        }).not.toThrow();

        // Garbage cannot prove a coordinate format, so the sanitized store
        // stays unstamped — the migration pass resolves and stamps it on load.
        expect(midiStore.value).toEqual({ ...defaultMidiStoreState, noteCoordinateFormat: undefined });
    });

    it('exposes a concrete unsigned u32 seed after default and legacy hydration', () => {
        const defaultState = require_midi_state();
        expectTypeOf(defaultState.probabilitySeed).toEqualTypeOf<number>();
        expect(isValidMidiProbabilitySeed(defaultState.probabilitySeed)).toBe(true);

        fake_doc.midi = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };
        midiStore.hydrate();

        const legacyHydratedState = require_midi_state();
        expectTypeOf(legacyHydratedState.probabilitySeed).toEqualTypeOf<number>();
        expect(legacyHydratedState.probabilitySeed).toBe(LEGACY_MIDI_PROBABILITY_SEED);
        expect(isValidMidiProbabilitySeed(legacyHydratedState.probabilitySeed)).toBe(true);
    });

    it('preserves the active seed when a legacy-shaped owner write omits it', () => {
        midiStore.set({
            probabilitySeed: 3_735_928_559,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });

        expect(require_midi_state().probabilitySeed).toBe(3_735_928_559);
    });

    it('should default malformed top-level maps independently without resetting valid siblings', () => {
        fake_doc.midi = {
            notesByClipId: 'not-a-map',
            ccByClipId: {
                'clip-cc': [{ id: 'cc-1', controller: 74, value: 0.5, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: 'not-a-map',
        };

        midiStore.hydrate();

        expect(midiStore.value).toEqual({
            probabilitySeed: defaultMidiStoreState.probabilitySeed,
            notesByClipId: {},
            ccByClipId: {
                'clip-cc': [{ id: 'cc-1', controller: 74, value: 0.5, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: {},
        });
    });

    it('should keep valid neighboring clip entries when malformed CRDT rows hydrate', () => {
        fake_doc.midi = {
            notesByClipId: {
                'clip-notes': [
                    { id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 90 },
                    { id: 'bad-note', pitch: 'high', startBeat: 0, duration: 1, velocity: 90 },
                ],
                'clip-bad-notes': 'not-an-array',
            },
            ccByClipId: {
                'clip-cc': [
                    { id: 'cc-1', controller: 74, value: 0.5, beat: 1, channel: 0 },
                    { id: 'bad-cc', controller: 7, value: 'loud', beat: 1, channel: 0 },
                ],
                'clip-bad-cc': 'not-an-array',
            },
            pitchBendByClipId: {
                'clip-pitch': [
                    { id: 'pitch-1', value: -2048, beat: 2, channel: 1 },
                    { id: 'bad-pitch', value: -2048, beat: null, channel: 1 },
                ],
                'clip-bad-pitch': 'not-an-array',
            },
        };

        midiStore.hydrate();

        expect(midiStore.value).toEqual({
            probabilitySeed: defaultMidiStoreState.probabilitySeed,
            notesByClipId: {
                'clip-notes': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
            },
            ccByClipId: {
                'clip-cc': [{ id: 'cc-1', controller: 74, value: 0.5, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: {
                'clip-pitch': [{ id: 'pitch-1', value: -2048, beat: 2, channel: 1 }],
            },
        });
    });

    it('should admit only integer pitch-bend rows inside the signed 14-bit wire range', () => {
        const row = (id: string, value: number) => ({ id, value, beat: 1, channel: 0 });
        fake_doc.midi = {
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-pitch': [
                    row('top', 8191),
                    row('bottom', -8192),
                    row('above-top', 8192),
                    row('below-bottom', -8193),
                    row('fractional', 1.5),
                    row('not-a-number', Number.NaN),
                ],
            },
        };

        midiStore.hydrate();
        expect(midiStore.value?.pitchBendByClipId['clip-pitch']?.map((point) => point.id)).toEqual(['top', 'bottom']);

        midiStore.set({
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: { 'clip-pitch': [row('top', 8191), row('above-top', 8192), row('fractional', 1.5)] },
        });
        expect(midiStore.value?.pitchBendByClipId['clip-pitch']?.map((point) => point.id)).toEqual(['top']);
    });

    it('should strip malformed optional note fields without dropping the valid parent note or clip', () => {
        fake_doc.midi = {
            notesByClipId: {
                'clip-notes': [
                    {
                        id: 'note-1',
                        pitch: 60,
                        startBeat: 0,
                        duration: 1,
                        velocity: 90,
                        probability: 'maybe',
                        pressure: 0.7,
                        slide: null,
                        pitchBend: -0.1,
                        pitchBendRangeSemitones: 'wide',
                        channel: 'one',
                        articulation: ' bad ',
                        stale: true,
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
            stale: true,
        };

        midiStore.hydrate();

        expect(midiStore.value).toEqual({
            probabilitySeed: defaultMidiStoreState.probabilitySeed,
            notesByClipId: {
                'clip-notes': [
                    {
                        id: 'note-1',
                        pitch: 60,
                        startBeat: 0,
                        duration: 1,
                        velocity: 90,
                        pressure: 0.7,
                        pitchBend: -0.1,
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    });

    it('keeps a pitch-bend row’s channel scope and drops a row whose scope is not a boolean', () => {
        fake_doc.midi = {
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-pitch': [
                    { id: 'scoped', value: 1, beat: 1, channel: 2, channelScoped: true },
                    { id: 'unscoped', value: 1, beat: 2, channel: 0 },
                    { id: 'malformed', value: 1, beat: 3, channel: 0, channelScoped: 'yes' },
                ],
            },
        };

        midiStore.hydrate();

        expect(midiStore.value?.pitchBendByClipId['clip-pitch']).toEqual([
            { id: 'scoped', value: 1, beat: 1, channel: 2, channelScoped: true },
            { id: 'unscoped', value: 1, beat: 2, channel: 0 },
        ]);
    });

    it('should preserve exact valid CRDT hydration without writing back', async () => {
        const valid_state = {
            probabilitySeed: 4_294_967_295,
            notesByClipId: {
                'clip-notes': [
                    {
                        id: 'note-1',
                        pitch: 60,
                        startBeat: 0,
                        duration: 1,
                        velocity: 90,
                        probability: 75,
                        pressure: 0.7,
                        slide: -0.2,
                        pitchBend: 0.1,
                        pitchBendRangeSemitones: 12,
                        channel: 2,
                        articulation: 'staccato',
                    },
                ],
            },
            ccByClipId: {
                'clip-cc': [{ id: 'cc-1', controller: 74, value: 0.5, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: {
                'clip-pitch': [
                    { id: 'pitch-1', value: -2048, beat: 2, channel: 1 },
                    { id: 'pitch-2', value: 4096, beat: 3, channel: 2, channelScoped: true },
                ],
            },
        } satisfies MidiStoreState;
        fake_doc.midi = valid_state;

        midiStore.hydrate();
        await flush_pending_frame();

        expect(midiStore.value).toEqual(valid_state);
        expect(mutation_count).toBe(0);
    });

    it('preserves the persisted unsigned u32 probability seed through CRDT hydration', () => {
        fake_doc.midi = {
            probabilitySeed: 3_735_928_559,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        midiStore.hydrate();

        expect(midiStore.value?.probabilitySeed).toBe(3_735_928_559);
    });

    it('replays the fixed probability tuple corpus from collaborative CRDT state', () => {
        fake_doc.midi = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [
                    { id: 'event-alpha', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
                    { id: 'event-beta', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        midiStore.hydrate();

        const acceptedIds = midiStore.value?.notesByClipId['clip-1']
            ?.filter((note) =>
                shouldPlayMidiEvent({
                    projectProbabilitySeed: midiStore.value?.probabilitySeed ?? 0,
                    clipId: 'clip-1',
                    eventId: note.id,
                    absoluteOccurrenceIndex: 0,
                    probabilityPercent: note.probability ?? 100,
                })
            )
            .map((note) => note.id);
        expect(acceptedIds).toEqual(['event-alpha']);
    });
});

describe('sanitizeMidiStoreState', () => {
    it('returns the default state with the fallback seed for a non-object input', () => {
        const result = sanitizeMidiStoreState('not-an-object', 42);
        expect(result).toEqual({ ...defaultMidiStoreState, probabilitySeed: 42 });
    });

    it('preserves a fully-exact state including optional note fields and the migrated list', () => {
        const exact = {
            probabilitySeed: 7,
            notesByClipId: {
                'clip-1': [
                    {
                        id: 'n1',
                        pitch: 60,
                        startBeat: 0,
                        duration: 1,
                        velocity: 90,
                        probability: 50,
                        pressure: 0.5,
                        slide: 0.25,
                        pitchBend: -0.1,
                        channel: 3,
                        recordingPassIndex: 0,
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
            migratedAbsoluteNoteClipIds: ['clip-1'],
        };
        const result = sanitizeMidiStoreState(exact);
        expect(result).toEqual(exact);
    });

    it('refuses a malformed present recording pass identity before any row normalization', () => {
        expect(() =>
            sanitizeMidiStoreState({
                notesByClipId: {
                    'clip-1': [
                        { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 90, recordingPassIndex: -1 },
                    ],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            })
        ).toThrow('Invalid MIDI recording pass identity');
    });

    it('rebuilds the state, carrying the migrated list only when it is a valid string array', () => {
        const result = sanitizeMidiStoreState({
            probabilitySeed: 5,
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
            migratedAbsoluteNoteClipIds: ['clip-1'],
        });
        expect(result.migratedAbsoluteNoteClipIds).toEqual(['clip-1']);

        const dropped = sanitizeMidiStoreState({
            probabilitySeed: 5,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
            migratedAbsoluteNoteClipIds: [1, 2, 3],
        });
        expect(dropped.migratedAbsoluteNoteClipIds).toBeUndefined();
    });

    it('falls back to the legacy seed when the input seed is invalid', () => {
        const result = sanitizeMidiStoreState({
            probabilitySeed: -5,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(result.probabilitySeed).toBe(LEGACY_MIDI_PROBABILITY_SEED);
    });

    describe('recorded expression curves', () => {
        const baseNote = { id: 'n1', pitch: 60, startBeat: 0, duration: 4, velocity: 90, pressure: 10 };

        function stateWithNote(note: Record<string, unknown>) {
            return {
                probabilitySeed: 7,
                notesByClipId: { 'clip-1': [note] },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
        }

        it('admits a note with valid curves in every dimension unchanged', () => {
            const exact = stateWithNote({
                ...baseNote,
                pitchBend: 0,
                pitchBendRangeSemitones: 48,
                expression: {
                    pressure: [
                        { offsetBeats: 1, value: 90 },
                        { offsetBeats: 1.8, value: 20 },
                    ],
                    slide: [{ offsetBeats: 1, value: 64 }],
                    pitchBend: [
                        { offsetBeats: 0.5, value: 4096 },
                        { offsetBeats: 1.5, value: -8192 },
                    ],
                },
            });

            expect(sanitizeMidiStoreState(exact)).toBe(exact);
        });

        // A malformed optional scalar is stripped while its note stays; a
        // malformed curve is handled the same way: that curve alone is dropped.
        it.each([
            [
                'out of order',
                [
                    { offsetBeats: 2, value: 90 },
                    { offsetBeats: 1, value: 20 },
                ],
            ],
            [
                'repeating an offset',
                [
                    { offsetBeats: 1, value: 90 },
                    { offsetBeats: 1, value: 20 },
                ],
            ],
            ['with a non-finite offset', [{ offsetBeats: Number.NaN, value: 90 }]],
            ['with a non-finite value', [{ offsetBeats: 1, value: Number.POSITIVE_INFINITY }]],
            ['with a point at the note end', [{ offsetBeats: 4, value: 90 }]],
            ['with a point beyond the note end', [{ offsetBeats: 5, value: 90 }]],
            ['with a point at note-on', [{ offsetBeats: 0, value: 90 }]],
            ['with a value above the 7-bit range', [{ offsetBeats: 1, value: 128 }]],
            ['with an extra point key', [{ offsetBeats: 1, value: 90, shape: 'linear' }]],
            ['empty', []],
            ['not an array', { offsetBeats: 1, value: 90 }],
        ])('strips a pressure curve %s and keeps the note and its valid slide curve', (_case, pressure) => {
            const result = sanitizeMidiStoreState(
                stateWithNote({
                    ...baseNote,
                    expression: { pressure, slide: [{ offsetBeats: 1, value: 64 }] },
                })
            );

            expect(result.notesByClipId['clip-1']).toEqual([
                { ...baseNote, expression: { slide: [{ offsetBeats: 1, value: 64 }] } },
            ]);
        });

        it('strips the whole expression when no curve in it is valid, keeping the note', () => {
            const result = sanitizeMidiStoreState(
                stateWithNote({
                    ...baseNote,
                    expression: { pressure: [{ offsetBeats: 9, value: 90 }], vibrato: [] },
                })
            );

            expect(result.notesByClipId['clip-1']).toEqual([baseNote]);
        });

        it('strips a pitch-bend curve outside the 14-bit wire range', () => {
            const result = sanitizeMidiStoreState(
                stateWithNote({ ...baseNote, expression: { pitchBend: [{ offsetBeats: 1, value: 8192 }] } })
            );

            expect(result.notesByClipId['clip-1']).toEqual([baseNote]);
        });
    });

    it('drops rows that fail validation while keeping valid ones in the same clip', () => {
        const result = sanitizeMidiStoreState({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-1': [
                    { id: 'good', pitch: 60, startBeat: 0, duration: 1, velocity: 90 },
                    { id: 'bad', pitch: 'no', startBeat: 0, duration: 1, velocity: 90 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(result.notesByClipId['clip-1']?.map((n) => n.id)).toEqual(['good']);
    });

    it('preserves boolean noteStartOnly on pitch-bend rows and drops rows with non-boolean values', () => {
        const result = sanitizeMidiStoreState({
            probabilitySeed: 1,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-1': [
                    { id: 'switch', value: 0, beat: 2, channel: 0, noteStartOnly: true },
                    { id: 'both', value: 4096, beat: 2, channel: 1, channelScoped: true, noteStartOnly: false },
                    { id: 'invalid', value: 0, beat: 3, channel: 0, noteStartOnly: 'yes' },
                ],
            },
        });
        expect(result.pitchBendByClipId['clip-1']).toEqual([
            { id: 'switch', value: 0, beat: 2, channel: 0, noteStartOnly: true },
            { id: 'both', value: 4096, beat: 2, channel: 1, channelScoped: true, noteStartOnly: false },
        ]);
    });
});
