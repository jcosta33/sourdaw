import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';

import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';

import { handleArpeggiate } from '../handleArpeggiate';

const mocks = vi.hoisted(() => ({
    projectArpeggio: vi.fn(() => []),
    restoreMidiClipNotes: vi.fn(() => 'written' as const),
}));

vi.mock('#/modules/MIDI/useCases', () => ({
    areMidiNoteSnapshotsEqual: vi.fn(() => false),
    getMidiClipNotesSnapshot: vi.fn(() => null),
    isValidMidiNoteSnapshot: vi.fn(() => true),
    matchesArpeggioProjection: vi.fn(() => false),
    projectArpeggio: mocks.projectArpeggio,
    projectMidiNotesByClipIdThroughRestores: vi.fn(() => ({})),
    readArpeggioSettings: vi.fn(() => null),
    projectSyncopatedArpeggio: vi.fn(() => null),
    restoreMidiClipNotes: mocks.restoreMidiClipNotes,
}));

describe('handleArpeggiate', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('provides a description based on pattern', () => {
        const desc1 = handleArpeggiate.describe({
            type: 'arpeggiate',
            payload: { clipId: 'c1', pattern: 'random' },
        });
        expect(desc1.label).toBe('Arpeggiate (random)');

        const desc2 = handleArpeggiate.describe({
            type: 'arpeggiate',
            payload: { clipId: 'c1' },
        });
        expect(desc2.label).toBe('Arpeggiate (up)');
    });

    it('executes and describes the app-guarded syncopated addition through exact MIDI snapshots', () => {
        const expectedNotes = [{ id: 'source', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 }];
        const addedNotes = [{ id: 'arp-1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100, channel: 0 }];
        const action = {
            type: 'arpeggiate' as const,
            payload: {
                clipId: 'clip-chords',
                pattern: 'up',
                rate: 8,
                octaves: 1,
                gate: 50,
                expectedTrackId: 'track-chords',
                trackName: 'Chords',
                expectedTrackFrozen: false,
                clipName: 'Chords Phrase',
                expectedClipLocked: false,
                expectedNotes,
                addedNotes,
            },
        };

        expect(handleArpeggiate.execute(action)).toEqual({ status: 'written' });
        expect(mocks.restoreMidiClipNotes).toHaveBeenCalledWith({
            clipId: 'clip-chords',
            notes: [...expectedNotes, ...addedNotes],
            expectedNotes,
            noteTransformReplayGuard: {
                trackId: 'track-chords',
                expectedTrackFrozen: false,
                expectedClipLocked: false,
            },
        });
        expect(mocks.projectArpeggio).not.toHaveBeenCalled();
        expect(handleArpeggiate.describe(action)).toEqual({
            label: 'Track "Chords" (track-chords), clip "Chords Phrase" (clip-chords): add 1 syncopated offbeat eighth-note arpeggio notes; preserve 1 source notes, absolute voicing, velocities, expression, and harmonic boundaries',
            inverseAction: {
                type: 'restoreMidiClipNotes',
                payload: {
                    clipId: 'clip-chords',
                    notes: expectedNotes,
                    expectedNotes: [...expectedNotes, ...addedNotes],
                    noteTransformReplayGuard: {
                        trackId: 'track-chords',
                        expectedTrackFrozen: false,
                        expectedClipLocked: false,
                    },
                },
            },
            redoAction: {
                type: 'restoreMidiClipNotes',
                payload: {
                    clipId: 'clip-chords',
                    notes: [...expectedNotes, ...addedNotes],
                    expectedNotes,
                    noteTransformReplayGuard: {
                        trackId: 'track-chords',
                        expectedTrackFrozen: false,
                        expectedClipLocked: false,
                    },
                },
            },
        });
    });

    it('keeps the app-owned guard path when valid display names are empty', () => {
        const expectedNotes = [{ id: 'source', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 }];
        const addedNotes = [{ id: 'arp-1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100, channel: 0 }];
        const action = {
            type: 'arpeggiate' as const,
            payload: {
                clipId: 'clip-chords',
                pattern: 'up',
                rate: 8,
                octaves: 1,
                gate: 50,
                expectedTrackId: 'track-chords',
                trackName: '',
                expectedTrackFrozen: false,
                clipName: '',
                expectedClipLocked: false,
                expectedNotes,
                addedNotes,
            },
        };

        expect(handleArpeggiate.execute(action)).toEqual({ status: 'written' });
        expect(mocks.restoreMidiClipNotes).toHaveBeenCalledWith({
            clipId: 'clip-chords',
            notes: [...expectedNotes, ...addedNotes],
            expectedNotes,
            noteTransformReplayGuard: {
                trackId: 'track-chords',
                expectedTrackFrozen: false,
                expectedClipLocked: false,
            },
        });
        expect(mocks.projectArpeggio).not.toHaveBeenCalled();
        expect(handleArpeggiate.describe(action).label).toContain('Track "" (track-chords), clip "" (clip-chords)');
    });

    it('rejects an incomplete app-owned guard bundle without arpeggiating directly', () => {
        const result = handleArpeggiate.execute({
            type: 'arpeggiate',
            payload: {
                clipId: 'clip-chords',
                pattern: 'up',
                rate: 8,
                octaves: 1,
                gate: 50,
                expectedTrackId: 'track-chords',
                expectedTrackFrozen: false,
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.restoreMidiClipNotes).not.toHaveBeenCalled();
        expect(mocks.projectArpeggio).not.toHaveBeenCalled();
    });

    it('is undoable', () => {
        expect(handleArpeggiate.undoable).toBe(true);
        expect(handleArpeggiate.requiresAbortCompensation).toBe(false);
    });
});

async function loadRealArpeggiate() {
    const { midiStore } = await import('#/modules/MIDI/stores');
    const { projectSyncopatedArpeggio, restoreMidiClipNotes } = await import('#/modules/MIDI/useCases');
    // Imported by relative path, not the aggregated `useCases`/`stores`
    // barrels: those re-export every file in the module, so importing
    // them here would force-load Arrangement use cases that need far
    // more of the MIDI barrel than this suite's mock provides.
    const { defaultTrackState, trackStore } = await import('../../../stores/trackStore');
    const { addClip } = await import('../../../useCases/clip/addClip');
    const { createTrack } = await import('../../../useCases/createTrack');
    const { setTrackStoreState } = await import('../../../useCases/setTrackStoreState');
    const { handleArpeggiate: realHandleArpeggiate } = await import('../handleArpeggiate');

    function prime(notes: MidiClipNoteSnapshot[], state: { frozen?: boolean; locked?: boolean } = {}): void {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'track-direct', kind: 'midi', name: 'Keys' })],
        });
        const clip = addClip({
            id: 'clip-direct',
            trackId: 'track-direct',
            startBeat: 0,
            endBeat: 8,
            name: 'Phrase',
            type: 'midi',
        });
        if (clip === null) {
            throw new Error('Expected a MIDI clip fixture');
        }
        const tracks = trackStore.value?.tracks ?? [];
        setTrackStoreState({
            ...defaultTrackState,
            tracks: tracks.map((track) => ({
                ...track,
                frozen: state.frozen === true,
                clips: track.clips.map((candidate) => ({ ...candidate, locked: state.locked === true })),
            })),
        });
        midiStore.set({ notesByClipId: { 'clip-direct': notes }, ccByClipId: {}, pitchBendByClipId: {} });
    }

    function writtenNotes(): Omit<MidiClipNoteSnapshot, 'id'>[] {
        return (midiStore.value?.notesByClipId['clip-direct'] ?? []).map(({ id: _id, ...note }) => note);
    }

    function reset(): void {
        setTrackStoreState(defaultTrackState);
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    }

    return {
        handle: realHandleArpeggiate,
        midiStore,
        prime,
        writtenNotes,
        reset,
        addClip,
        createTrack,
        defaultTrackState,
        setTrackStoreState,
        projectSyncopatedArpeggio,
        restoreMidiClipNotes,
    };
}

const DIRECT_CHORD: MidiClipNoteSnapshot[] = [
    { id: 'c', pitch: 60, startBeat: 0, duration: 1, velocity: 70 },
    { id: 'e', pitch: 64, startBeat: 0, duration: 1, velocity: 90 },
];

describe('handleArpeggiate against the real MIDI store', () => {
    const CLIP_ID = 'clip-curved-chord';

    let real: Awaited<ReturnType<typeof loadRealArpeggiate>>;

    // Loading the real, unmocked MIDI and Arrangement barrels is module
    // initialization, so it is paid once here rather than inside a test's budget.
    beforeAll(async () => {
        vi.resetModules();
        vi.doUnmock('#/modules/MIDI/useCases');
        real = await loadRealArpeggiate();
    }, 120000);

    beforeEach(() => {
        real.reset();
    });

    // This describe is the file's last suite, so no later test in this file
    // reads the module registry through the mocked barrel; leaving it
    // unmocked keeps `vi.doMock`'s partial factory from having to satisfy
    // the whole barrel's coverage.
    afterAll(() => {
        vi.resetModules();
    });

    it('writes the arpeggio the payload settings describe', async () => {
        const { handle, prime, writtenNotes } = real;
        prime(DIRECT_CHORD);

        expect(
            handle.execute({
                type: 'arpeggiate',
                payload: { clipId: 'clip-direct', pattern: 'down', rate: 8, octaves: 2, gate: 50 },
            })
        ).toEqual({ status: 'written' });

        expect(writtenNotes()).toEqual([
            { pitch: 76, startBeat: 0, duration: 0.25, velocity: 70 },
            { pitch: 72, startBeat: 0.5, duration: 0.25, velocity: 70 },
        ]);
    });

    it('writes sixteenth notes going up over one octave when the payload names no settings', async () => {
        const { handle, prime, writtenNotes } = real;
        prime(DIRECT_CHORD);

        void handle.execute({ type: 'arpeggiate', payload: { clipId: 'clip-direct' } });

        expect(writtenNotes().map((note) => note.pitch)).toEqual([60, 64, 60, 64]);
        expect(writtenNotes()[1]).toEqual({ pitch: 64, startBeat: 0.25, duration: 0.2, velocity: 70 });
    });

    it.each([
        ['a locked clip', { locked: true }, {}],
        ['a frozen track', { frozen: true }, {}],
        ['an unknown pattern', {}, { pattern: 'sideways' }],
        ['0 octaves', {}, { octaves: 0 }],
        ['1.5 octaves', {}, { octaves: 1.5 }],
        ['5 octaves', {}, { octaves: 5 }],
        ['a hundred million octaves', {}, { octaves: 1e8 }],
        ['a gate of 0', {}, { gate: 0 }],
        ['a gate of 101', {}, { gate: 101 }],
        ['a gate that is not a number', {}, { gate: Number.NaN }],
    ])('refuses %s and keeps its notes', async (_name, state, settings) => {
        const { handle, midiStore, prime } = real;
        prime(DIRECT_CHORD, state);

        expect(handle.execute({ type: 'arpeggiate', payload: { clipId: 'clip-direct', ...settings } })).toEqual({
            status: 'conflict',
        });
        expect(midiStore.value?.notesByClipId['clip-direct']).toEqual(DIRECT_CHORD);
    });

    it('writes nothing for a clip without notes', async () => {
        const { handle, prime } = real;
        prime([]);

        expect(handle.execute({ type: 'arpeggiate', payload: { clipId: 'clip-direct' } })).toEqual({
            status: 'no-write',
        });
    });

    it('admits the syncopated arpeggio inverse and returns the clip to its curved source notes', () => {
        const {
            handle: realHandleArpeggiate,
            midiStore,
            addClip,
            createTrack,
            defaultTrackState,
            setTrackStoreState,
            projectSyncopatedArpeggio,
            restoreMidiClipNotes,
        } = real;

        const TRACK_ID = 'track-chords';
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: TRACK_ID, kind: 'midi', name: 'Chords' })],
        });
        if (
            addClip({
                id: CLIP_ID,
                trackId: TRACK_ID,
                startBeat: 0,
                endBeat: 8,
                name: 'Chords Phrase',
                type: 'midi',
            }) === null
        ) {
            throw new Error('Expected a MIDI clip fixture');
        }

        const sourceNotes = [
            {
                id: 'c1',
                pitch: 60,
                startBeat: 0,
                duration: 2,
                velocity: 100,
                channel: 0,
                pressure: 10,
                expression: { pressure: [{ offsetBeats: 1, value: 90 }] },
            },
            { id: 'e1', pitch: 64, startBeat: 0, duration: 2, velocity: 90, channel: 0 },
        ];
        midiStore.set({ notesByClipId: { [CLIP_ID]: sourceNotes }, ccByClipId: {}, pitchBendByClipId: {} });

        const projection = projectSyncopatedArpeggio({ notes: sourceNotes });
        if (!projection) {
            throw new Error('Expected a syncopated arpeggio projection from the curved chord fixture');
        }
        const addedNotes = projection.addedNotes.map((note, index) => ({ id: `arp-${String(index)}`, ...note }));

        const action = {
            type: 'arpeggiate' as const,
            payload: {
                clipId: CLIP_ID,
                expectedTrackId: TRACK_ID,
                trackName: 'Chords',
                expectedTrackFrozen: false,
                clipName: 'Chords Phrase',
                expectedClipLocked: false,
                expectedNotes: sourceNotes,
                addedNotes,
            },
        };

        expect(realHandleArpeggiate.execute(action)).toEqual({ status: 'written' });

        const inverse = realHandleArpeggiate.describe(action).inverseAction;
        if (inverse?.type !== 'restoreMidiClipNotes') {
            throw new Error('Expected a restoreMidiClipNotes inverse action');
        }

        expect(restoreMidiClipNotes(inverse.payload)).toBe('written');
        expect(midiStore.value?.notesByClipId[CLIP_ID]).toEqual(sourceNotes);
    });

    it('reports conflicts, validates guarded payloads, and suppresses inverse on diverged context describe', () => {
        const {
            handle,
            midiStore,
            addClip,
            createTrack,
            defaultTrackState,
            setTrackStoreState,
            projectSyncopatedArpeggio,
        } = real;
        expect(handle.canReportConflict).toBe(true);
        const TRACK_ID = 'track-arp-guard';
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: TRACK_ID, kind: 'midi', name: 'Chords' })],
        });
        addClip({
            id: 'clip-arp-guard',
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 4,
            name: 'Phrase',
            type: 'midi',
        });
        const sourceNotes = [
            { id: 'c1', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 },
            { id: 'e1', pitch: 64, startBeat: 0, duration: 2, velocity: 90, channel: 0 },
        ];
        const projection = projectSyncopatedArpeggio({ notes: sourceNotes });
        if (!projection) {
            throw new Error('Expected projection');
        }
        const action = {
            type: 'arpeggiate' as const,
            payload: {
                clipId: 'clip-arp-guard',
                expectedTrackId: TRACK_ID,
                trackName: 'Chords',
                expectedTrackFrozen: false,
                clipName: 'Phrase',
                expectedClipLocked: false,
                expectedNotes: sourceNotes,
                addedNotes: projection.addedNotes.map((note, index) => ({ id: `arp-${String(index)}`, ...note })),
            },
        };
        midiStore.set({
            notesByClipId: { 'clip-arp-guard': [{ id: 'peer', pitch: 67, startBeat: 0, duration: 1, velocity: 80 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const context = { actions: [action], actionIndex: 0 };
        expect(handle.validate?.(action, context)).toBe(false);
        expect(handle.compensationRefusalReason?.(action, context)).toBe('Clip "clip-arp-guard" notes have changed');
        expect(handle.describe(action, context).inverseAction).toBeNull();
    });
});
