import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { applyNoteExpression, getCompensationDelay } from '#/modules/AudioEngine/useCases';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';

import {
    appliedAddress,
    denseCurve,
    appliedExpression,
    fermenterStripWithControls,
    frameAt,
    scheduleFermenterNotes,
} from '../../../__tests__/scheduleMidiNotesExpressionHelpers';
import { resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // audit MD-2 — a recorded MPE note must sound its captured expression on
    // playback, through the same surface the live Web MIDI handlers use.
    describe('MPE per-note expression on scheduled playback', () => {
        describe('recorded expression curves', () => {
            it('addresses every in-window update to the note pitch and channel', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 67,
                        channel: 3,
                        startBeat: 0,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                // The note-on's own update and both curve changes, all posted by this one window.
                const voice = { trackId: 'track-1', note: 67, channel: 3 };
                expect(appliedAddress()).toEqual([voice, voice, voice]);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 40, 90]);
            });

            it('addresses a change posted in a later window to the note pitch and channel', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 67,
                        channel: 3,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1, value: 80 }] },
                    },
                ]);

                await scheduleMidiNotes(0, 1.5, 0, new Set<string>(), [], defaultTransportState, 120);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);

                await scheduleMidiNotes(1.5, 3, 1.5, new Set<string>(), [], defaultTransportState, 120);

                // The second update is the change the first window parked, posted by the second.
                const voice = { trackId: 'track-1', note: 67, channel: 3 };
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 80]);
                expect(appliedAddress()).toEqual([voice, voice]);
            });

            it('applies each point at its own frame, across a tempo change inside the note', async () => {
                const { noteOn, noteOff } = fermenterStripWithControls();
                // 120 BPM to beat 2, 60 BPM after: beats 1 to 4 span 3 s, and
                // the points at beats 1.5, 2.5 and 3.5 sit at 0.75 s, 1.5 s and 2.5 s.
                (tempoMapStore as { value: unknown }).value = {
                    changes: [
                        { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 'tempo-1', beat: 2, tempo: 60, curve: 'instant' },
                    ],
                };
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        slide: 64,
                        pitchBend: 1000,
                        pitchBendRangeSemitones: 12,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1.5, value: 90 },
                                { offsetBeats: 2.5, value: 20 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                const carried = { slide: 64, pitchBend: 1000 };
                expect(appliedExpression()).toEqual([
                    { sampleFrame: frameAt(0.5), expression: { pressure: 10, ...carried }, bendRangeSemitones: 12 },
                    { sampleFrame: frameAt(0.75), expression: { pressure: 40, ...carried }, bendRangeSemitones: 12 },
                    { sampleFrame: frameAt(1.5), expression: { pressure: 90, ...carried }, bendRangeSemitones: 12 },
                    { sampleFrame: frameAt(2.5), expression: { pressure: 20, ...carried }, bendRangeSemitones: 12 },
                ]);
                expect(noteOff.mock.calls[0]![1]).toBe(frameAt(3));
                // The note-on is queued ahead of the first update at its frame.
                expect(noteOn.mock.calls[0]![2]).toBe(frameAt(0.5));
                expect(noteOn.mock.invocationCallOrder[0]).toBeLessThan(
                    vi.mocked(applyNoteExpression).mock.invocationCallOrder[0]!
                );
            });

            it('plays the curve of a note recorded without any note-on expression', async () => {
                // Aftertouch that arrives after key-down records a curve on a note whose key-down carried no
                // pressure, slide or bend, so the note has no scalars to gate the curve on.
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1.5, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    // The note-on's own update is neutral, as for any note without expression.
                    [frameAt(0.5), undefined],
                    [frameAt(0.75), 40],
                    [frameAt(1.25), 90],
                ]);
            });

            it('places each point at the compensated note-on frame plus its own offset', async () => {
                const { noteOn } = fermenterStripWithControls();
                // The track's plugin delay moves the whole note, so a point keeps its offset from the note-on.
                vi.mocked(getCompensationDelay).mockReturnValue(0.05);
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 2,
                        velocity: 100,
                        pressure: 10,
                        expression: {
                            // Closer to the note-on than the compensation is, so a point that missed the
                            // delay would land before the note it belongs to.
                            pressure: [
                                { offsetBeats: 0.05, value: 40 },
                                { offsetBeats: 0.5, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                const noteOnFrame = frameAt(0.5 + 0.05);
                expect(noteOn.mock.calls[0]![2]).toBe(noteOnFrame);
                // A beat is 24 000 frames at 120 BPM: the offsets are 1 200 and 12 000 frames.
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [noteOnFrame, 10],
                    [noteOnFrame + 1_200, 40],
                    [noteOnFrame + 12_000, 90],
                ]);
                expect(noteOn.mock.invocationCallOrder[0]).toBeLessThan(
                    vi.mocked(applyNoteExpression).mock.invocationCallOrder[0]!
                );
            });

            it('carries the dimension that did not move at each point', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 0,
                        duration: 2,
                        velocity: 100,
                        pressure: 10,
                        slide: 64,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1, value: 90 },
                            ],
                            pitchBend: [{ offsetBeats: 0.25, value: 1000 }],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression)).toEqual([
                    { pressure: 10, slide: 64, pitchBend: undefined },
                    { pressure: 10, slide: 64, pitchBend: 1000 },
                    { pressure: 40, slide: 64, pitchBend: 1000 },
                    { pressure: 90, slide: 64, pitchBend: 1000 },
                ]);
            });

            it('merges a point on the start frame into the start event', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 2,
                        velocity: 100,
                        pressure: 10,
                        expression: {
                            pressure: [
                                { offsetBeats: 1e-6, value: 70 },
                                { offsetBeats: 1, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.5), 70],
                    [frameAt(1), 90],
                ]);
            });

            it('posts nothing at or after the frame the release is posted on', async () => {
                const { noteOff } = fermenterStripWithControls();
                // The loop ends the note after one beat, so the points at
                // beats 1.5 and 2 of the recording never play.
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 3,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 0.5, value: 40 },
                                    { offsetBeats: 1, value: 90 },
                                    { offsetBeats: 2, value: 20 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 1 }
                );
                vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
                    input.events.map((event) => ({ ...event, duration: 1 }))
                );

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                const releaseFrame = noteOff.mock.calls[0]![1] as number;
                expect(releaseFrame).toBe(frameAt(0.5));
                expect(appliedExpression().map(({ sampleFrame }) => sampleFrame)).toEqual([0, frameAt(0.25)]);
                expect(appliedExpression().every(({ sampleFrame }) => (sampleFrame ?? 0) < releaseFrame)).toBe(true);
            });

            it('moves the points with a grooved note on each pass of a looped clip', async () => {
                const { noteOn } = fermenterStripWithControls();
                // The groove pushes every note a quarter beat late.
                vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
                    input.events.map((event) => ({
                        ...event,
                        startBeat: input.iterationStartBeat + event.startBeat - input.midiOffsetBeats + 0.25,
                    }))
                );
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0.5,
                            duration: 1,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 0.5, value: 80 }] },
                        },
                    ],
                    { loopEnabled: true, loopLength: 2 }
                );

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                // Passes start at beats 0 and 2: the notes sound at 0.75 and
                // 2.75, their curve points half a beat after.
                expect(noteOn.mock.calls.map((call) => call[2])).toEqual([frameAt(0.375), frameAt(1.375)]);
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.375), 10],
                    [frameAt(0.625), 80],
                    [frameAt(1.375), 10],
                    [frameAt(1.625), 80],
                ]);
            });

            it('posts each change in the window that contains it, not with the note', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1, value: 80 }] },
                    },
                ]);

                // The point at beat 2 lies in the second window, though the note starts in the first.
                await scheduleMidiNotes(0, 1.5, 0, new Set<string>(), [], defaultTransportState, 120);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);

                await scheduleMidiNotes(1.5, 3, 1.5, new Set<string>(), [], defaultTransportState, 120);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 80]);
                expect(appliedExpression().map(({ sampleFrame }) => sampleFrame)).toEqual([frameAt(0.5), frameAt(1)]);
            });

            it('posts only the in-window changes of a recording-capped curve on each call', async () => {
                const { noteOff } = fermenterStripWithControls();
                // A full recording: 4096 points over a 16-beat note, 256 to a beat.
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 16,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: denseCurve(4095, 16 / 4096) },
                        },
                    ],
                    { endBeat: 16 }
                );

                const perCall: number[] = [];
                for (let fromBeat = 0; fromBeat < 16; fromBeat += 1) {
                    const before = vi.mocked(applyNoteExpression).mock.calls.length;
                    await scheduleMidiNotes(
                        fromBeat,
                        fromBeat + 1,
                        fromBeat,
                        new Set<string>(),
                        [],
                        defaultTransportState,
                        120
                    );
                    perCall.push(vi.mocked(applyNoteExpression).mock.calls.length - before);
                }

                // The first window carries the note-on's own update and its 256 points (the one on beat 1 belongs
                // to the second); no call carries more than a beat's share.
                expect(perCall[0]).toBe(1 + 255);
                expect(Math.max(...perCall)).toBeLessThanOrEqual(256 + 1);
                expect(perCall.reduce((sum, count) => sum + count, 0)).toBe(1 + 4095);
                // Every change lands before the release the first call posted.
                const releaseFrame = noteOff.mock.calls[0]![1] as number;
                expect(appliedExpression().every(({ sampleFrame }) => (sampleFrame ?? 0) < releaseFrame)).toBe(true);
            });
        });
    });
});
