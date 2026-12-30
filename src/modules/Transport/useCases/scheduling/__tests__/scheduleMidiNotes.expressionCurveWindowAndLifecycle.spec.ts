import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { applyNoteExpression, getCompensationDelay } from '#/modules/AudioEngine/useCases';

import {
    denseCurve,
    appliedExpression,
    fermenterStripWithControls,
    frameAt,
    scheduleFermenterNotes,
} from '../../../__tests__/scheduleMidiNotesExpressionHelpers';
import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { disposePlayheadScheduler } from '../../playheadScheduler/disposePlayheadScheduler';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // audit MD-2 — a recorded MPE note must sound its captured expression on
    // playback, through the same surface the live Web MIDI handlers use.
    describe('MPE per-note expression on scheduled playback', () => {
        describe('recorded expression curves', () => {
            it('never posts more than the window share of a dense chord', async () => {
                fermenterStripWithControls();
                const chord = [60, 64, 67].map((pitch) => ({
                    id: `n${pitch}`,
                    pitch,
                    startBeat: 0,
                    duration: 16,
                    velocity: 100,
                    pressure: 10,
                    expression: { pressure: denseCurve(4095, 16 / 4096) },
                }));
                scheduleFermenterNotes(chord, { endBeat: 16 });

                // A look-ahead window of a tenth of a second at 120 BPM is a fifth of a beat.
                const windowBeats = 0.2;
                const postedPerCall: number[] = [];
                for (let fromBeat = 0; fromBeat < 16; fromBeat += windowBeats) {
                    const before = vi.mocked(applyNoteExpression).mock.calls.length;
                    await scheduleMidiNotes(
                        fromBeat,
                        fromBeat + windowBeats,
                        fromBeat,
                        new Set<string>(),
                        [],
                        defaultTransportState,
                        120
                    );
                    postedPerCall.push(vi.mocked(applyNoteExpression).mock.calls.length - before);
                }

                // 256 points a beat make about 51 a window per note; the notes' three start updates ride in the first.
                expect(Math.max(...postedPerCall)).toBeLessThanOrEqual(3 * 52 + 3);
                expect(postedPerCall.reduce((sum, count) => sum + count, 0)).toBe(3 * 4096);
            });

            it('posts no change for a note a seek lands inside, which the window never started', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1.5, value: 80 }] },
                    },
                ]);

                // Playback begins at beat 2, inside the note: nothing starts it, so nothing bends it.
                await scheduleMidiNotes(2, 3, 2, new Set<string>(), [], defaultTransportState, 120);
                await scheduleMidiNotes(3, 4, 3, new Set<string>(), [], defaultTransportState, 120);

                expect(applyNoteExpression).not.toHaveBeenCalled();
            });

            it('drops the changes of a started note when playback stops', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 0,
                        duration: 4,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 2, value: 80 }] },
                    },
                ]);

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The stop door of the scheduler is the one that forgets what a playback parked.
                disposePlayheadScheduler();
                await scheduleMidiNotes(1, 3, 1, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('drops the changes of a started note when a window opens at a relocation', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 0.5,
                        duration: 4,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1.5, value: 80 }] },
                    },
                ]);

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // Playback jumps back past the note's start; the beat 2 change was parked for the old position.
                await scheduleMidiNotes(
                    1.5,
                    2.5,
                    1.5,
                    new Set<string>(),
                    [],
                    defaultTransportState,
                    120,
                    undefined,
                    true
                );

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('gives a note the expression in force when its track resumes, never the skipped change late', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 2, value: 80 },
                                    { offsetBeats: 4.5, value: 90 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The windows through beat 3 were not run for this track. The beat 2 change is not posted at its
                // own frame, which has passed, but the held note must not stay on the pressure it had before it.
                await scheduleMidiNotes(3, 5, 3, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 80, 90]);
            });

            it('chases a held note to the expression in force at the window a muted track resumes in', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 2, value: 80 },
                                    { offsetBeats: 4.5, value: 90 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 8 }
                );
                const setMuted = (muted: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                muted,
                                clips: [midiClip({ endBeat: 8 })],
                                devices: [{ id: 'device-1', type: 'fermenter' }],
                            }),
                        ],
                    };
                };

                // The track's plugin delay moves everything it plays, the chase included.
                vi.mocked(getCompensationDelay).mockImplementation((trackId) => (trackId === 'track-1' ? 0.05 : 0));

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                setMuted(true);
                await scheduleMidiNotes(1, 3, 0, new Set<string>(), [], defaultTransportState, 120);
                setMuted(false);
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                // The beat 2 change fell in the muted window: it is posted once, at the frame beat 3 opens the
                // window on (not at its own, passed, frame), then the window's own beat 4.5 change follows.
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.05), 10],
                    [frameAt(1.5 + 0.05), 80],
                    [frameAt(2.25 + 0.05), 90],
                ]);
            });

            it('posts a chase after the note-ons that share its frame, as an update follows its note-on', async () => {
                const { noteOn } = fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'held',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 2, value: 80 }] },
                        },
                        { id: 'struck', pitch: 67, startBeat: 3, duration: 1, velocity: 100, pressure: 20 },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                // The chase of the held note and the note struck on beat 3 share a frame; the held note's chase
                // is taken first, but the engine must still receive the note-on ahead of it.
                const struckNoteOn = noteOn.mock.invocationCallOrder[1]!;
                const chase = vi
                    .mocked(applyNoteExpression)
                    .mock.calls.findIndex(([input]) => input.note === 64 && input.expression.pressure === 80);
                expect(noteOn.mock.calls[1]![0]).toBe(67);
                expect(struckNoteOn).toBeLessThan(vi.mocked(applyNoteExpression).mock.invocationCallOrder[chase]!);
            });

            it('posts nothing for a held note released before the window its track resumes in', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 2.5,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 2, value: 80 }] },
                        },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The note was released at beat 2.5, while the track did not run: nothing addresses it at beat 3.
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });
        });
    });
});
