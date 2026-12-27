import { afterEach, describe, expect, it } from 'vitest';

import { type Clip, takeLaneStore, type TakeLaneStoreState } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';

const first = { id: 'first-row', pitch: 60, startBeat: 5.5, duration: 1, velocity: 90, recordingPassIndex: 0 };
const second = { id: 'second-row', pitch: 64, startBeat: 9.5, duration: 1, velocity: 85, recordingPassIndex: 1 };
const source = {
    sourceClipId: 'original',
    sourceEntryBeat: 5,
    sourceEndBeat: 9,
    phaseHeadBeat: 0,
    passLengthBeats: 4,
    rows: {
        notes: { present: true, value: [first, second] },
        controlChanges: { present: true, value: [] },
        pitchBends: { present: true, value: [] },
    },
};

/**
 * Two passes of a loop [0, 4) recording that began at 0: the first reads
 * source 5 at its pass head 0, the next a pass deeper.
 */
function laneState(): TakeLaneStoreState {
    return {
        lanes: [
            {
                id: 'lane',
                trackId: 'track',
                takes: [
                    {
                        id: 'first',
                        clipId: 'clip',
                        name: 'First',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                        recordingPassIndex: 0,
                        midiSource: source,
                    },
                    {
                        id: 'second',
                        clipId: 'clip',
                        name: 'Second',
                        startBeat: 0,
                        endBeat: 12,
                        selected: false,
                        recordingPassIndex: 1,
                        // The loop's next pass: it opens on the same loop start, a pass deeper in the source.
                        midiSource: { ...source, sourceEntryBeat: 9, sourceEndBeat: 13 },
                    },
                ],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 8, takeId: 'first' },
                    { startBeat: 8, endBeat: 12, takeId: 'second' },
                ],
            },
        ],
    };
}

const loopingClip = { id: 'clip', startBeat: 0, endBeat: 12, loopEnabled: true, loopLength: 4 };

describe('piano roll frozen take occurrence ownership', () => {
    it('shows two selected passes and gives repeated occurrences unique view identities with one original row owner', () => {
        // A looping clip restarts the first pass's region every loop length, as live does.
        const result = projectPianoRollTakeNotes(loopingClip, 'track', laneState());
        expect(result.notes.map((note) => [note.pitch, note.startBeat])).toEqual([
            [60, 0.5],
            [60, 4.5],
            [64, 8.5],
        ]);
        expect(new Set(result.notes.map((note) => note.id)).size).toBe(3);
        const firstOwner = result.ownersByViewId.get(result.notes[0]!.id);
        const repeatOwner = result.ownersByViewId.get(result.notes[1]!.id);
        expect(firstOwner?.row).toBe(first);
        expect(repeatOwner?.row).toBe(first);
        expect(firstOwner?.occurrenceIndex).toBe(0);
        expect(repeatOwner?.occurrenceIndex).toBe(1);
        expect(result.ownersByViewId.get(result.notes[2]!.id)?.takeId).toBe('second');
    });

    function stateReading(rows: (typeof first)[]): TakeLaneStoreState {
        const state = laneState();
        const lane = state.lanes[0]!;
        lane.activeCompRegions = [{ startBeat: 0, endBeat: 4, takeId: 'first' }];
        lane.takes[0]!.midiSource = { ...source, rows: { ...source.rows, notes: { present: true, value: rows } } };
        return state;
    }

    it('marks the looped views that show a row start, apart from wrapped tails', () => {
        const atStart = { ...first, id: 'at-start', startBeat: 5, duration: 0.25 };
        const folded = { ...first, id: 'folded', startBeat: 4.5, duration: 0.25 };
        const wrapping = { ...first, id: 'wrapping', startBeat: 8.98, duration: 0.5 };
        const result = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 },
            'track',
            stateReading([folded, atStart, wrapping])
        );

        const shown = result.notes.map((note) => {
            const owner = result.ownersByViewId.get(note.id);
            return [owner?.row.id, Math.round(note.startBeat * 100) / 100, owner?.showsNoteStart];
        });

        expect(shown).toHaveLength(4);
        expect(shown).toEqual(
            expect.arrayContaining([
                ['at-start', 0, true],
                ['wrapping', 0, false],
                ['folded', 3.5, true],
                ['wrapping', 3.98, true],
            ])
        );
    });

    it('ends a looped base gap view at the first cut after it, from a window in a later pass', () => {
        const state = laneState();
        state.lanes[0]!.activeCompRegions = [{ startBeat: 9, endBeat: 12, takeId: 'first' }];
        const base = { id: 'base-note', pitch: 70, startBeat: 0.98, duration: 0.5, velocity: 80 };

        const result = projectPianoRollTakeNotes(loopingClip, 'track', state, [base]);

        expect(result.baseOwnersByViewId.get(result.baseNotes[0]!.id)?.soundingEndBeat).toBe(1);
    });

    it('walks the repeats of a region outside the window only when a row room is asked for', () => {
        const repeatsOutsideWindow = 4096;
        // Shorter than the one-beat loop, so its first view is its start and no tail wraps in ahead of it.
        const state = stateReading([{ ...first, duration: 0.25 }]);
        const lane = state.lanes[0]!;
        const take = lane.takes[0]!;
        let phaseHeadReads = 0;
        // Listing a repeat reads the take's phase head, so the reads count the repeats walked.
        const farSource = {
            ...take.midiSource!,
            readEndBeat: 5.75,
            get phaseHeadBeat() {
                phaseHeadReads += 1;
                return 0;
            },
        };
        lane.takes.push({ ...take, id: 'far', midiSource: farSource });
        lane.activeCompRegions.push({ startBeat: 4, endBeat: 4 + repeatsOutsideWindow, takeId: 'far' });

        const result = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 + repeatsOutsideWindow, loopEnabled: true, loopLength: 1 },
            'track',
            state,
            { baseRows: [], window: { fromBeat: 0, toBeat: 4, maxWork: 1_000_000, maxOutput: 100_000 } }
        );
        const readsAfterProjection = phaseHeadReads;
        const owner = result.ownersByViewId.get(result.notes[0]!.id)!;
        const roomBeats = result.takeRowRoomBeats(owner);

        expect(readsAfterProjection).toBeLessThan(10);
        expect(phaseHeadReads - readsAfterProjection).toBeGreaterThanOrEqual(repeatsOutsideWindow);
        // The far region stops reading the row a quarter beat after it, before its own repeat ends.
        expect(owner.soundingEndBeat - owner.displayedStartBeat).toBe(0.5);
        expect(roomBeats).toBe(0.25);
    });

    it('marks a clipped head as not showing its row start', () => {
        const held = { ...first, id: 'held', startBeat: 4.5, duration: 1 };

        const result = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            stateReading([held])
        );

        expect(result.notes.map((note) => note.startBeat)).toEqual([0]);
        expect(result.ownersByViewId.get(result.notes[0]!.id)?.showsNoteStart).toBe(false);
    });

    it('retains original occurrence IDs when a bounded query reads only the later repeat', () => {
        const full = projectPianoRollTakeNotes(loopingClip, 'track', laneState());
        const bounded = projectPianoRollTakeNotes(loopingClip, 'track', laneState(), {
            baseRows: [],
            window: {
                fromBeat: 4,
                toBeat: 8,
                maxWork: 100,
                maxOutput: 10,
            },
        });
        expect(bounded.notes).toEqual(full.notes.filter((note) => note.startBeat >= 4 && note.startBeat < 8));
        expect(bounded.ownersByViewId.get(bounded.notes[0]!.id)).toEqual(full.ownersByViewId.get(full.notes[1]!.id));
    });

    it('retains frozen controller and bend ownership and carry provenance inside a bounded query', () => {
        const state = laneState();
        const take = state.lanes[0]!.takes[0]!;
        take.midiSource = {
            ...take.midiSource!,
            rows: {
                ...take.midiSource!.rows,
                controlChanges: {
                    present: true,
                    value: [{ id: 'pedal', controller: 64, value: 127, channel: 0, beat: 4.8 }],
                },
                pitchBends: { present: true, value: [{ id: 'bend', value: 2048, channel: 0, beat: 4.9 }] },
            },
        };
        const projected = projectPianoRollTakeNotes(loopingClip, 'track', state, {
            baseRows: [],
            window: {
                fromBeat: 0,
                toBeat: 4,
                maxWork: 1_000,
                maxOutput: 100,
            },
        });
        expect(projected.frozenControllers).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ownerClipId: 'original',
                    takeId: 'first',
                    occurrenceIndex: 0,
                    origin: 'carried',
                    sourceBeat: 4.8,
                    row: expect.objectContaining({ id: 'pedal', beat: 0 }),
                }),
            ])
        );
        expect(projected.frozenPitchBends).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ownerClipId: 'original',
                    takeId: 'first',
                    occurrenceIndex: 0,
                    origin: 'carried',
                    sourceBeat: 4.9,
                    row: expect.objectContaining({ id: 'bend', beat: 0 }),
                }),
            ])
        );
    });

    it('refuses before enumerating a query with too many repeats', () => {
        expect(() =>
            projectPianoRollTakeNotes(loopingClip, 'track', laneState(), {
                baseRows: [],
                window: {
                    fromBeat: 0,
                    toBeat: 12,
                    maxWork: 1,
                    maxOutput: 10,
                },
            })
        ).toThrow('MIDI projection work budget exceeded');
    });

    it('refuses a nonprogressing loop coordinate and a deep folded source before projection', () => {
        const distant = laneState();
        distant.lanes[0]!.activeCompRegions = [{ startBeat: 1e16, endBeat: 1e16 + 100, takeId: 'first' }];
        expect(() =>
            projectPianoRollTakeNotes(
                { ...loopingClip, startBeat: 1e16, endBeat: 1e16 + 100, loopLength: 1 },
                'track',
                distant,
                { baseRows: [], window: { fromBeat: 1e16, toBeat: 1e16 + 10, maxWork: 10_000, maxOutput: 100 } }
            )
        ).toThrow('MIDI projection work budget exceeded');

        const deep = laneState();
        const take = deep.lanes[0]!.takes[0]!;
        take.midiSource = { ...take.midiSource!, sourceEntryBeat: 1e9, sourceEndBeat: 1e9 + 4 };
        expect(() =>
            projectPianoRollTakeNotes(loopingClip, 'track', deep, {
                baseRows: [],
                window: {
                    fromBeat: 0,
                    toBeat: 4,
                    maxWork: 10_000,
                    maxOutput: 100,
                },
            })
        ).toThrow('MIDI projection work budget exceeded');
    });

    it('projects a trimmed anchored base clip on the original loop seams in a late window', () => {
        const clip = {
            id: 'clip',
            startBeat: 1,
            endBeat: 12,
            midiOffsetBeats: 1,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        };
        const source = { id: 'head', pitch: 67, startBeat: 0, duration: 0.25, velocity: 80 };
        const result = projectPianoRollTakeNotes(clip, 'track', null, {
            baseRows: [source],
            window: {
                fromBeat: 4,
                toBeat: 9,
                maxWork: 100,
                maxOutput: 10,
            },
        });
        expect(result.baseOccurrences.map((entry) => [entry.row.id, entry.startBeat])).toEqual([
            ['head', 4],
            ['head', 8],
        ]);
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
    });

    it('maps insertion through a selected region to original source coordinates and pass identity', () => {
        const placement = { ...loopingClip, startBeat: 2, midiOffsetBeats: 2 };
        const result = projectPianoRollTakeNotes(placement, 'track', laneState());
        expect(result.insertOwnerAtBeat(8.5)).toEqual({
            laneId: 'lane',
            takeId: 'second',
            sourceClipId: 'original',
            sourceBeat: 17.5,
            recordingPassIndex: 1,
            slotPresent: true,
        });
        expect(result.insertOwnerAtBeat(20)).toBeNull();

        // Live comp playback of the same passes, before any freeze, reads the same source beat there.
        const live = laneState();
        live.lanes[0]!.takes = live.lanes[0]!.takes.map(({ midiSource, ...take }) => ({
            ...take,
            sourceOffsetBeats: midiSource!.sourceEntryBeat - midiSource!.phaseHeadBeat,
        }));
        takeLaneStore.set(live);
        const clip: Clip = {
            ...placement,
            trackId: 'track',
            name: 'Recording',
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#000',
            locked: false,
            muted: false,
        };
        const fragment = resolveClipsWithComping('track', [clip]).find(
            (candidate) => candidate.startBeat <= 8.5 && candidate.endBeat > 8.5
        );
        expect((fragment?.midiOffsetBeats ?? 0) + 8.5 - (fragment?.startBeat ?? 0)).toBe(17.5);
    });

    it('clips base notes around a selected empty region and keeps both gap views on one base row', () => {
        const state = laneState();
        state.lanes[0]!.activeCompRegions = [{ startBeat: 2, endBeat: 4, takeId: 'first' }];
        const base = {
            id: 'base-held',
            pitch: 70,
            startBeat: 0,
            duration: 6,
            velocity: 80,
            expression: {
                pressure: [
                    { offsetBeats: 1, value: 20 },
                    { offsetBeats: 3, value: 40 },
                    { offsetBeats: 5, value: 60 },
                ],
            },
        };
        const result = projectPianoRollTakeNotes({ id: 'clip', startBeat: 0, endBeat: 6 }, 'track', state, [base]);
        expect(result.baseNotes.map((note) => [note.startBeat, note.duration])).toEqual([
            [0, 2],
            [4, 2],
        ]);
        expect(result.baseNotes[0]?.id).not.toBe(result.baseNotes[1]?.id);
        expect(result.baseNotes.map((note) => result.baseOwnersByViewId.get(note.id)?.row)).toEqual([base, base]);
        expect(result.baseNotes[1]?.expression?.pressure?.map((point) => point.offsetBeats)).toEqual([1]);
        expect(result.insertOwnerAtBeat(2.5)?.takeId).toBe('first');
        expect(result.insertOwnerAtBeat(4.5)).toBeNull();
    });

    it('keeps the stored start of a base note in a gap that starts on a non-dyadic beat', () => {
        const gapStart = 0.03;
        const storedStart = 0.29;
        expect(gapStart + (storedStart - gapStart)).not.toBe(storedStart);
        const state = laneState();
        state.lanes[0]!.activeCompRegions = [{ startBeat: 0, endBeat: gapStart, takeId: 'first' }];
        const base = { id: 'base-note', pitch: 70, startBeat: storedStart, duration: 1, velocity: 80 };

        const result = projectPianoRollTakeNotes({ id: 'clip', startBeat: 0, endBeat: 6 }, 'track', state, [base]);

        expect(result.baseNotes.map((note) => note.startBeat)).toEqual([storedStart]);
        expect(result.baseNotes.map((note) => result.baseOwnersByViewId.get(note.id)?.displayedStartBeat)).toEqual([
            storedStart,
        ]);
    });

    it('stores a base-gap drag exactly on its target through the displayed-start arithmetic the drag uses', () => {
        const gapStart = 0.03;
        const storedStart = 0.29;
        const target = 0.175;
        expect(storedStart + (target - (gapStart + (storedStart - gapStart)))).not.toBe(target);
        const state = laneState();
        state.lanes[0]!.activeCompRegions = [{ startBeat: 0, endBeat: gapStart, takeId: 'first' }];
        const base = { id: 'base-note', pitch: 70, startBeat: storedStart, duration: 1, velocity: 80 };

        const result = projectPianoRollTakeNotes({ id: 'clip', startBeat: 0, endBeat: 6 }, 'track', state, [base]);
        const owner = result.baseOwnersByViewId.get(result.baseNotes[0]!.id)!;

        // The expression usePianoRollInteractions evaluates for a base-gap drag: stored + (target - shown).
        expect(owner.row.startBeat + (target - owner.displayedStartBeat)).toBe(target);
    });

    it('stores a drag of a note in a moved window within one ulp of its target (editPianoRollTakeNote arithmetic)', () => {
        const target = 0.175;
        const state = laneState();
        const moved = { ...first, startBeat: 5.29 };
        state.lanes[0]!.takes[0]!.midiSource = {
            ...source,
            rows: { ...source.rows, notes: { present: true, value: [moved] } },
        };
        const result = projectPianoRollTakeNotes({ id: 'clip', startBeat: 0, endBeat: 12 }, 'track', state, []);
        const owner = result.ownersByViewId.get(result.notes[0]!.id)!;

        const stored = owner.row.startBeat + (target - owner.displayedStartBeat);

        const sourceTarget = 5 + target;
        expect(stored).not.toBe(owner.row.startBeat);
        expect(Math.abs(stored - sourceTarget)).toBeLessThanOrEqual(Number.EPSILON * 8);
    });
});

describe('piano roll frozen take run-up', () => {
    // Recorded from 6 in loop [8, 12): the first pass's take opens on the loop, its run-up before it.
    const runUp = { id: 'run-up', pitch: 61, startBeat: 0.5, duration: 0.25, velocity: 90, recordingPassIndex: 0 };
    const inLoop = { id: 'in-loop', pitch: 62, startBeat: 3, duration: 0.25, velocity: 90, recordingPassIndex: 0 };
    function runUpLane(region: { startBeat: number; endBeat: number }): TakeLaneStoreState {
        return {
            lanes: [
                {
                    id: 'lane',
                    trackId: 'track',
                    takes: [
                        {
                            id: 'first-pass',
                            clipId: 'clip',
                            name: 'First pass',
                            startBeat: 8,
                            endBeat: 12,
                            selected: true,
                            recordingPassIndex: 0,
                            midiSource: {
                                sourceClipId: 'original',
                                sourceEntryBeat: 2,
                                sourceEndBeat: 6,
                                phaseHeadBeat: 8,
                                passLengthBeats: 4,
                                rows: {
                                    notes: { present: true, value: [runUp, inLoop] },
                                    controlChanges: { present: true, value: [] },
                                    pitchBends: { present: true, value: [] },
                                },
                            },
                        },
                    ],
                    activeCompRegions: [{ ...region, takeId: 'first-pass' }],
                },
            ],
        };
    }
    const clip = { id: 'clip', startBeat: 6, endBeat: 13 };

    it('shows the run-up of a comped first pass from the clip start', () => {
        const result = projectPianoRollTakeNotes(clip, 'track', runUpLane({ startBeat: 6, endBeat: 12 }));

        expect(result.notes.map((note) => [note.pitch, note.startBeat])).toEqual([
            [61, 0.5],
            [62, 3],
        ]);
        expect(result.ownersByViewId.get(result.notes[0]!.id)).toMatchObject({ row: runUp, occurrenceIndex: 0 });
    });

    it('shows the run-up under a comp that ends at the take start and inserts into it at its source beat', () => {
        const result = projectPianoRollTakeNotes(clip, 'track', runUpLane({ startBeat: 6, endBeat: 8 }));

        expect(result.notes.map((note) => [note.pitch, note.startBeat])).toEqual([[61, 0.5]]);
        expect(result.insertOwnerAtBeat(1)).toMatchObject({
            takeId: 'first-pass',
            sourceBeat: 1,
            recordingPassIndex: 0,
        });
    });

    it('projects the selected frozen take notes and excludes base notes when activeCompRegions is empty', () => {
        const promotedState = laneState();
        promotedState.lanes[0]!.activeCompRegions = [];
        promotedState.lanes[0]!.takes = promotedState.lanes[0]!.takes.map((take) => ({
            ...take,
            selected: take.id === 'second',
        }));
        const baseNote = { id: 'base-note', pitch: 55, startBeat: 1, duration: 1, velocity: 90 };

        const result = projectPianoRollTakeNotes(loopingClip, 'track', promotedState, [baseNote]);
        expect(result.notes.map((note) => [note.pitch, note.startBeat])).toEqual([
            [64, 0.5],
            [64, 4.5],
            [64, 8.5],
        ]);
        expect(result.baseNotes).toEqual([]);
        expect(result.coveredWindows).toEqual([{ startBeat: 0, endBeat: 12 }]);

        // activeCompRegions continues to take precedence over selected when non-empty.
        const regionWinsState = laneState();
        regionWinsState.lanes[0]!.takes = regionWinsState.lanes[0]!.takes.map((take) => ({
            ...take,
            selected: take.id === 'second',
        }));
        regionWinsState.lanes[0]!.activeCompRegions = [{ startBeat: 0, endBeat: 12, takeId: 'first' }];
        const regionResult = projectPianoRollTakeNotes(loopingClip, 'track', regionWinsState, [baseNote]);
        expect(regionResult.notes.map((note) => [note.pitch, note.startBeat])).toEqual([
            [60, 0.5],
            [60, 4.5],
            [60, 8.5],
        ]);
    });
});
