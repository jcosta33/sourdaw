import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { applyNoteExpression, ensureTrackStrip, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import {
    appliedAddress,
    appliedExpression,
    fermenterStripWithControls,
    frameAt,
    scheduleFermenterNotes,
} from '../../../__tests__/scheduleMidiNotesExpressionHelpers';
import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // audit MD-2 — a recorded MPE note must sound its captured expression on
    // playback, through the same surface the live Web MIDI handlers use.
    describe('MPE per-note expression on scheduled playback', () => {
        describe('recorded expression curves', () => {
            it('drops the parked changes of a note whose instrument was bypassed mid-note', async () => {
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
                            expression: { pressure: [{ offsetBeats: 4.5, value: 90 }] },
                        },
                    ],
                    { endBeat: 8 }
                );
                const setBypassed = (bypassed: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                clips: [midiClip({ endBeat: 8 })],
                                devices: [{ id: 'device-1', type: 'fermenter', bypassed }],
                            }),
                        ],
                    };
                };

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The bypass sends allNotesOff outside the transport teardown: the note is gone.
                setBypassed(true);
                await scheduleMidiNotes(1, 2, 0, new Set<string>(), [], defaultTransportState, 120);
                setBypassed(false);
                await scheduleMidiNotes(2, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('drops the parked changes of a note bypassed while its track was muted, which the unmute must not chase', async () => {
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
                const setState = (muted: boolean, bypassed: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                muted,
                                clips: [midiClip({ endBeat: 8 })],
                                devices: [{ id: 'device-1', type: 'fermenter', bypassed }],
                            }),
                        ],
                    };
                };

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                setState(true, true);
                await scheduleMidiNotes(1, 3, 0, new Set<string>(), [], defaultTransportState, 120);
                setState(false, false);
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('drops the parked changes of a note when the instrument is swapped mid-note', async () => {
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
                            expression: { pressure: [{ offsetBeats: 4.5, value: 90 }] },
                        },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The new instrument voiced no note: the strip carries a node for it, as the engine would build.
                vi.mocked(ensureTrackStrip).mockImplementation(
                    () =>
                        ({
                            gainNode: {},
                            preFaderTap: { connect: vi.fn() },
                            deviceNodes: [
                                {
                                    type: 'fermenter',
                                    deviceId: 'device-2',
                                    fermenterControls: {
                                        ready: true,
                                        noteOn: vi.fn(),
                                        noteOff: vi.fn(),
                                        noteExpression: vi.fn(),
                                    },
                                },
                            ],
                        }) as never
                );
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            clips: [midiClip({ endBeat: 8 })],
                            devices: [{ id: 'device-2', type: 'fermenter' }],
                        }),
                    ],
                };
                await scheduleMidiNotes(1, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('posts none of a note’s changes at or after the frame the loop seam ends its pass', async () => {
                fermenterStripWithControls();
                // The transport loops beats 0 to 4. Note A starts at beat 3 and its curve runs three beats past
                // the seam; note B starts at the loop start on the same pitch and channel.
                scheduleFermenterNotes(
                    [
                        {
                            id: 'a',
                            pitch: 64,
                            startBeat: 3,
                            duration: 4,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 0.5, value: 40 },
                                    { offsetBeats: 1.5, value: 50 },
                                    { offsetBeats: 2.5, value: 60 },
                                    { offsetBeats: 3.5, value: 70 },
                                ],
                            },
                        },
                        { id: 'b', pitch: 64, startBeat: 0, duration: 1, velocity: 100, pressure: 33 },
                    ],
                    { endBeat: 8 }
                );

                // The dying pass ends at the seam; the incoming pass opens at the loop start on the audio clock's
                // seam instant (beat 4 is half a second after beat 3 at 120 BPM).
                await scheduleMidiNotes(3, 4, 3, new Set<string>(), [], defaultTransportState, 120);
                vi.mocked(getCurrentTime).mockReturnValue(0.5);
                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120, undefined, true);
                // The incoming pass goes on through the beats where the dying pass's note had changes left.
                vi.mocked(getCurrentTime).mockReturnValue(1);
                await scheduleMidiNotes(1, 3, 1, new Set<string>(), [], defaultTransportState, 120);

                const seamFrame = frameAt(0.5);
                const pressures = appliedExpression().map(({ sampleFrame, expression }) => [
                    sampleFrame,
                    expression.pressure,
                ]);
                // B's own start is the only update at or after the seam instant, and A's one change before it stays.
                expect(pressures.filter(([sampleFrame]) => (sampleFrame ?? 0) >= seamFrame)).toEqual([[seamFrame, 33]]);
                expect(pressures).toEqual([
                    [frameAt(0), 10],
                    [frameAt(0.25), 40],
                    [seamFrame, 33],
                ]);
            });

            // The export's case for the same track (scheduleTrackClips.spec.ts, "plays the curves of a note a Yeast
            // track plays, as live playback does"): Yeast hands the note's template, curves included, to the notes it
            // plays, and both routes place the same updates on the same frames.
            it('plays the curves of a note a Yeast track plays, as the export does', async () => {
                const { noteOn } = fermenterStripWithControls();
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [
                        { id: 'y', type: 'yeast' },
                        { id: 'device-1', type: 'fermenter' },
                    ],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 2,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 1, value: 90 },
                                    ],
                                },
                            },
                        ],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(noteOn.mock.calls.map((call) => call[2])).toEqual([frameAt(0.5)]);
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.5), 10],
                    [frameAt(0.75), 40],
                    [frameAt(1), 90],
                ]);
            });

            // The export's case: scheduleTrackClips.spec.ts, "posts no curve for a note a Yeast track generates".
            it('posts no curve for a note a Yeast track generates, which no curve was recorded on', async () => {
                const { noteOn } = fermenterStripWithControls();
                const routeId = 'live-yeast:track-1:clip-1:0';
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [
                        { id: 'y', type: 'yeast' },
                        { id: 'device-1', type: 'fermenter' },
                    ],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 2,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 1, value: 90 },
                                    ],
                                },
                            },
                        ],
                    },
                };
                // An arpeggiator step: a fresh instance and another pitch, struck while the source note is held.
                vi.mocked(processYeastMidi).mockImplementation(({ events }) =>
                    Promise.resolve([
                        ...events,
                        {
                            timeSamples: frameAt(1.5),
                            timePpq: 3,
                            durationSamples: frameAt(0.5),
                            trackId: routeId,
                            noteInstanceId: 'arp-step-1',
                            kind: { type: 'noteOn', channel: 0, note: 71, velocity: 100 },
                        },
                    ])
                );

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(noteOn.mock.calls.map((call) => [call[0], call[2]])).toEqual([
                    [64, frameAt(0.5)],
                    [71, frameAt(1.5)],
                ]);
                const generatedUpdates = vi
                    .mocked(applyNoteExpression)
                    .mock.calls.map(([input]) => input)
                    .filter((input) => input.note === 71);
                expect(generatedUpdates.map((input) => [input.sampleFrame, input.expression.pressure])).toEqual([
                    [frameAt(1.5), 10],
                ]);
                expect(appliedAddress().filter((address) => address.note === 64)).toHaveLength(3);
            });
        });
    });
});
