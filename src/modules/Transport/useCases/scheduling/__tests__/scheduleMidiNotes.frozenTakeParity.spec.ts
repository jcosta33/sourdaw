import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Clip, takeLaneStore, type TakeLaneStoreState, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';

import {
    midiClip,
    midiTrack,
    type MidiNote,
    realMidiUseCases,
    resetScheduleMidiNotesMocks,
    shouldPlayProbability,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    describe.each([
        { route: 'direct', devices: [] },
        { route: 'Yeast', devices: [{ id: 'y', type: 'yeast' }] },
    ])('a frozen take against the live fragment it replaces, through the $route route', ({ devices }) => {
        // Pass 0 of a loop recorded from 8 sounds source 0 at its pass head 8, four beats a pass. A live
        // fragment of it reads the clip's rows from its own media offset through the direct route; the
        // frozen one reads the captured rows through the route under test, so each case schedules the
        // same comp both ways and compares what sounds.
        const passZero = (rows: readonly MidiNote[]) => ({
            sourceClipId: 'clip-1',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: rows },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        });
        /** A comp of Pass 0 over [startBeat, endBeat) of `clip`, as comp resolution hands it to the scheduler. */
        const comped = (clip: Clip, startBeat: number, endBeat: number) => ({
            ...clip,
            startBeat,
            endBeat,
            regionStartBeat: startBeat,
            regionEndBeat: endBeat,
            sourceStartBeat: 8,
            midiOffsetBeats: startBeat - 8,
            midiTakeRecordingPassIndex: 0,
        });
        const row = (id: string, pitch: number, startBeat: number, probability = 100, duration = 0.25): MidiNote => ({
            id,
            pitch,
            startBeat,
            duration,
            velocity: 100,
            probability,
            recordingPassIndex: 0,
        });

        async function heard(
            fragments: readonly ReturnType<typeof comped>[],
            rows: readonly MidiNote[],
            frozen: boolean
        ) {
            vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
            vi.mocked(scheduleNote).mockClear();
            shouldPlayProbability.mockClear();
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ clips: fragments, devices: frozen ? devices : [] })],
            };
            (midiStore as { value: unknown }).value = {
                probabilitySeed: 0xdecafbad,
                notesByClipId: { 'clip-1': frozen ? [] : rows },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            vi.mocked(resolveClipsWithComping).mockReturnValue(
                fragments.map((fragment) =>
                    frozen ? { ...fragment, midiTakeId: 'pass-0', midiTakeSource: passZero(rows) } : fragment
                )
            );
            await scheduleMidiNotes(0, 24, 0, new Set<string>(), [], defaultTransportState, 120);
            return {
                notes: vi
                    .mocked(scheduleNote)
                    .mock.calls.map(([, , pitch, time, duration]) => [pitch, time, duration])
                    .sort((left, right) => Number(left[1]) - Number(right[1]) || Number(left[0]) - Number(right[0])),
                rolls: shouldPlayProbability.mock.calls
                    .map(([input]) => `${input.eventId}@${input.absoluteOccurrenceIndex}`)
                    .sort(),
            };
        }

        const chanceRows = [0.25, 1.25, 2.25, 3.25].map((startBeat, index) =>
            row(`chance-${index}`, 60 + index, startBeat, 50)
        );
        const looping = midiClip({ startBeat: 8, endBeat: 24, loopEnabled: true, loopLength: 4 });

        it('rolls each repeat of a split on the loop grid on the occurrence the unsplit comp rolled it on', async () => {
            const live = await heard([comped(looping, 8, 24)], chanceRows, false);
            const frozen = await heard(
                [comped(looping, 8, 16), { ...comped(looping, 16, 24), id: 'right' }],
                chanceRows,
                true
            );

            expect(live.rolls).toContain('chance-0@3');
            expect(frozen).toEqual(live);
        });

        it('keeps counting occurrences on the take’s own grid past an off-grid split', async () => {
            const live = await heard([comped(looping, 8, 24)], chanceRows, false);
            const frozen = await heard(
                [comped(looping, 8, 17), { ...comped(looping, 17, 24), id: 'right' }],
                chanceRows,
                true
            );

            expect(frozen.notes).toEqual(live.notes);
            // The right fragment opens two loops past the pass head: its repeats roll as the third and
            // fourth. Only 20.25 moves, onto the repeat that opens at 17, as live counts a fragment's repeats.
            const outsideTheRestart = (roll: string) => roll !== 'chance-0@3' && roll !== 'chance-0@2';
            expect(frozen.rolls.filter(outsideTheRestart)).toEqual(live.rolls.filter(outsideTheRestart));
            expect(frozen.rolls.filter((roll) => roll.startsWith('chance-1'))).toEqual([
                'chance-1@0',
                'chance-1@1',
                'chance-1@2',
                'chance-1@3',
            ]);
        });

        it.each([2, 3])(
            'restarts a comp looping every %d beats of a four-beat pass where live restarts it',
            async (loopLength) => {
                // `held` outlasts the loop, so the loop length, not the pass, bounds how long it sounds.
                const rows = [
                    row('a', 60, 0.25),
                    row('b', 61, 1.25),
                    row('c', 62, 2.25),
                    row('d', 63, 3.25),
                    row('held', 64, 0.5, 100, 3.25),
                ];
                const clip = midiClip({ startBeat: 8, endBeat: 20, loopEnabled: true, loopLength });
                const live = await heard([comped(clip, 8, 20)], rows, false);
                const frozen = await heard([comped(clip, 8, 20)], rows, true);

                // A repeat that restarted on the pass length instead would sound 60 at 8.25, 12.25 and 16.25 only.
                expect(live.notes.filter(([pitch]) => pitch === 60)).toHaveLength(12 / loopLength);
                // Live holds it for one whole loop length each repeat, wrapping what outlasts the repeat
                // into its head: twelve beats over the comp, six seconds at half a second a beat.
                const heldSeconds = live.notes
                    .filter(([pitch]) => pitch === 64)
                    .reduce((total, [, , duration]) => total + Number(duration), 0);
                expect(heldSeconds).toBeCloseTo(6, 9);
                expect(frozen).toEqual(live);
            }
        );

        it.each([
            {
                clip: 'a clip slipped three beats into its notes',
                clipOffset: 3,
                origin: { occurrenceOriginDepthBeats: 4 },
            },
            // A source saved before capture recorded its origin depth counts from where its first
            // source beat sounds, 8 - 4: live's origin whenever the clip carried no MIDI offset.
            { clip: 'an unslipped clip, from a source saved without its origin depth', clipOffset: 0, origin: {} },
        ])(
            'rolls a split take on $clip on the occurrences live rolled before the split',
            async ({ clipOffset, origin }) => {
                // Take 1 sits four beats deep in a recording at 8, so live reads media clipOffset + t - 4 at
                // beat t and counts the take's occurrences from beat 4: the comp opening at 10 starts on its
                // second. A split at 18 freezes the take onto both halves; the real comp resolution hands
                // the scheduler each side.
                const rows = [10.25, 11.25, 12.25, 13.25].map((beat, index) => ({
                    ...row(`slipped-${index}`, 60 + index, clipOffset + beat - 4, 50),
                    recordingPassIndex: 1,
                }));
                const take = {
                    id: 'take-1',
                    name: 'Take 1',
                    clipId: 'clip-1',
                    startBeat: 8,
                    endBeat: 12,
                    selected: false,
                    sourceOffsetBeats: 4,
                    recordingPassIndex: 1,
                };
                // As capture writes it: the pass head at the take start, entering media clipOffset + 8 - 4.
                const midiSource = {
                    sourceClipId: 'clip-1',
                    sourceEntryBeat: clipOffset + 4,
                    sourceEndBeat: clipOffset + 8,
                    phaseHeadBeat: 8,
                    passLengthBeats: 4,
                    ...origin,
                    rows: {
                        notes: { present: true, value: rows },
                        controlChanges: { present: false, value: [] },
                        pitchBends: { present: false, value: [] },
                    },
                };
                const slipped = { startBeat: 8, loopEnabled: true, loopLength: 4, midiOffsetBeats: clipOffset };
                const realArrangementUseCases = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
                    '#/modules/Arrangement/useCases'
                );
                type CompLane = Pick<TakeLaneStoreState['lanes'][number], 'takes' | 'activeCompRegions'>;
                const resolved = (clips: Clip[], lane: CompLane) => {
                    takeLaneStore.set({ lanes: [{ id: 'lane', trackId: 'track-1', ...lane }] });
                    return realArrangementUseCases.resolveClipsWithComping('track-1', clips);
                };
                const scheduled = async (clips: Clip[], fragments: ReturnType<typeof resolved>, frozen: boolean) => {
                    vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
                    vi.mocked(scheduleNote).mockClear();
                    shouldPlayProbability.mockClear();
                    (trackStore as { value: unknown }).value = {
                        tracks: [midiTrack({ clips, devices: frozen ? devices : [] })],
                    };
                    (midiStore as { value: unknown }).value = {
                        probabilitySeed: 0xdecafbad,
                        notesByClipId: { 'clip-1': frozen ? [] : rows },
                        ccByClipId: {},
                        pitchBendByClipId: {},
                    };
                    vi.mocked(resolveClipsWithComping).mockReturnValue(fragments);
                    await scheduleMidiNotes(0, 24, 0, new Set<string>(), [], defaultTransportState, 120);
                    return {
                        notes: vi
                            .mocked(scheduleNote)
                            .mock.calls.map(([, , pitch, time]) => [pitch, time])
                            .sort((left, right) => Number(left[1]) - Number(right[1])),
                        rolls: [
                            ...new Set(
                                shouldPlayProbability.mock.calls.map(
                                    ([input]) => `${input.eventId}@${input.absoluteOccurrenceIndex}`
                                )
                            ),
                        ].sort(),
                    };
                };

                try {
                    const unsplit = [midiClip({ ...slipped, endBeat: 24 })];
                    const live = await scheduled(
                        unsplit,
                        resolved(unsplit, {
                            takes: [take],
                            activeCompRegions: [{ startBeat: 10, endBeat: 24, takeId: 'take-1' }],
                        }),
                        false
                    );
                    const split = [
                        midiClip({ ...slipped, endBeat: 18 }),
                        midiClip({
                            ...slipped,
                            id: 'right',
                            startBeat: 18,
                            endBeat: 24,
                            midiOffsetBeats: clipOffset + 10,
                        }),
                    ];
                    const frozen = await scheduled(
                        split,
                        resolved(split, {
                            takes: [
                                { ...take, midiSource },
                                {
                                    ...take,
                                    id: 'take-1:right',
                                    clipId: 'right',
                                    startBeat: 18,
                                    endBeat: 24,
                                    midiSource,
                                },
                            ],
                            activeCompRegions: [
                                { startBeat: 10, endBeat: 18, takeId: 'take-1' },
                                { startBeat: 18, endBeat: 24, takeId: 'take-1:right' },
                            ],
                        }),
                        true
                    );

                    expect(live.rolls).toContain('slipped-0@1');
                    expect(live.rolls).not.toContain('slipped-0@0');
                    expect(frozen.notes).toEqual(live.notes);
                    // Live also rolls rows the clip end cuts from the last repeat; frozen rolls none live did not.
                    expect(frozen.rolls.length).toBeGreaterThan(0);
                    expect(live.rolls).toEqual(expect.arrayContaining(frozen.rolls));
                } finally {
                    takeLaneStore.set({ lanes: [] });
                }
            }
        );

        it('reads a comp that does not loop straight through, past the pass end', async () => {
            const rows = [row('before', 60, 0.25), row('a', 61, 1.25), row('b', 62, 3.25), row('past', 63, 5.5)];
            const clip = midiClip({ startBeat: 8, endBeat: 20 });
            const live = await heard([comped(clip, 9, 20)], rows, false);
            const frozen = await heard([comped(clip, 9, 20)], rows, true);

            expect(live.notes.map(([pitch]) => pitch)).toEqual([61, 62, 63]);
            expect(frozen).toEqual(live);
        });
    });
});
