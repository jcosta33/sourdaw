import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { applyNoteExpression, ensureTrackStrip } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { scheduleNote } from '#/modules/Synth/useCases';

import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // audit MD-8, review round 1 — MD-8 made the live path RPN-aware and left
    // playback pinned at the MPE default. Declare ±12, record a bend, play it
    // back: live sounded +6 semitones, playback +24. The note now carries the
    // range it was performed under and both scheduled sites read it.
    describe('recorded pitch-bend depth (live↔playback parity)', () => {
        function bentNote(overrides: Record<string, unknown>) {
            return {
                id: 'n1',
                pitch: 60,
                startBeat: 0.25,
                duration: 0.25,
                velocity: 100,
                // Half-scale bend: +4096 of 8192.
                pitchBend: 4096,
                ...overrides,
            };
        }

        function scheduleBentNote(note: Record<string, unknown>, devices?: unknown[]) {
            const overrides: Record<string, unknown> = { clips: [midiClip()] };
            if (devices) {
                overrides.devices = devices;
            }
            const track = midiTrack(overrides);
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': [note] } };
        }

        it('plays a built-in synth bend at the range it was recorded under', async () => {
            scheduleBentNote(bentNote({ pitchBendRangeSemitones: 12 }));

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // scheduleNote(ctx, dest, pitch, time, duration, velocity, params, mpe, gain)
            const mpe = vi.mocked(scheduleNote).mock.calls[0]?.[7];
            expect(mpe?.pitchBend).toBe(4096);
            expect(mpe?.pitchBendRangeSemitones).toBe(12);
        });

        it('sounds that bend at the depth performed, not four times deeper', async () => {
            scheduleBentNote(bentNote({ pitchBendRangeSemitones: 12 }));

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            const mpe = vi.mocked(scheduleNote).mock.calls[0]?.[7];
            const soundedSemitones = ((mpe?.pitchBend ?? 0) / 8192) * (mpe?.pitchBendRangeSemitones ?? 0);
            // Half-scale bend at ±12 st. Re-interpreted at the MPE default it
            // would be +24 — the divergence this closes.
            expect(soundedSemitones).toBeCloseTo(6, 10);
        });

        it('omits the range entirely for a note that carries expression but never bent', async () => {
            // A range on a note with no bend describes nothing and the synth
            // never reads it. Emitting it would make every exact-shape
            // assertion downstream pin a fallback instead of a decision.
            scheduleBentNote({ id: 'n1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100, pressure: 64 });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            const mpe = vi.mocked(scheduleNote).mock.calls[0]?.[7];
            expect(mpe?.pressure).toBe(64);
            expect(mpe).not.toHaveProperty('pitchBendRangeSemitones');
        });

        it('falls back to the MPE default for a note recorded before the range was captured', async () => {
            // Existing recordings carry no range and were performed at ±48.
            scheduleBentNote(bentNote({}));

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]?.[7]?.pitchBendRangeSemitones).toBe(48);
        });

        it('passes the recorded range to the worklet-synth expression surface', async () => {
            scheduleBentNote(bentNote({ pitchBendRangeSemitones: 12 }), [{ id: 'ferm-1', type: 'fermenter' }]);
            vi.mocked(ensureTrackStrip).mockReturnValue({
                gainNode: {},
                preFaderTap: { connect: vi.fn() },
                deviceNodes: [
                    {
                        deviceId: 'ferm-1',
                        type: 'fermenter',
                        fermenterControls: { ready: true, noteOn: vi.fn(), noteOff: vi.fn() },
                    },
                ],
            } as never);

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith(expect.objectContaining({ bendRangeSemitones: 12 }));
        });

        it('defaults the worklet-synth range for a note with no recorded range', async () => {
            scheduleBentNote(bentNote({}), [{ id: 'ferm-1', type: 'fermenter' }]);
            vi.mocked(ensureTrackStrip).mockReturnValue({
                gainNode: {},
                preFaderTap: { connect: vi.fn() },
                deviceNodes: [
                    {
                        deviceId: 'ferm-1',
                        type: 'fermenter',
                        fermenterControls: { ready: true, noteOn: vi.fn(), noteOff: vi.fn() },
                    },
                ],
            } as never);

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith(expect.objectContaining({ bendRangeSemitones: 48 }));
        });
    });

    // audit MD-2 — a recorded MPE note must sound its captured expression on
    // playback, through the same surface the live Web MIDI handlers use.
    describe('MPE per-note expression on scheduled playback', () => {
        function fermenterStripWithNoteCapture() {
            const noteOn = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'fermenter',
                                deviceId: 'device-1',
                                fermenterControls: { ready: true, noteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            return noteOn;
        }

        it('applies the captured pressure, slide and bend at the note own start frame', async () => {
            const noteOn = fermenterStripWithNoteCapture();
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'device-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            pressure: 90,
                            slide: 20,
                            pitchBend: -4096,
                            channel: 3,
                        },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(noteOn).toHaveBeenCalledTimes(1);
            const noteSampleFrame = vi.mocked(noteOn).mock.calls[0]![2] as number;
            expect(applyNoteExpression).toHaveBeenCalledTimes(1);
            expect(applyNoteExpression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 3,
                expression: { pressure: 90, slide: 20, pitchBend: -4096 },
                sampleFrame: noteSampleFrame,
                // This note carries no recorded range, so it plays at the depth
                // it was performed at before RPN 0 was decoded (audit MD-8).
                bendRangeSemitones: 48,
            });
            // The note-on and note-off carry the same member channel, so the
            // engine can address this note rather than the pitch.
            expect(vi.mocked(noteOn).mock.calls[0]![3]).toBe(3);
        });

        it('clamps loaded out-of-range expression to the offline MPE ranges', async () => {
            fermenterStripWithNoteCapture();
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'device-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            pressure: 200,
                            slide: -10,
                            pitchBend: 9000,
                            pitchBendRangeSemitones: 200,
                        },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 0,
                expression: { pressure: 127, slide: 0, pitchBend: 8191 },
                sampleFrame: expect.any(Number),
                bendRangeSemitones: 127,
            });
        });

        it('passes the same clamped expression to the built-in synth', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            pressure: 200,
                            slide: -10,
                            pitchBend: 9000,
                            pitchBendRangeSemitones: 200,
                        },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]![7]).toEqual({
                pressure: 127,
                slide: 0,
                pitchBend: 8191,
                pitchBendRangeSemitones: 127,
            });
        });

        it('forwards an unexpressive note as three neutral dimensions, never a stale value', async () => {
            fermenterStripWithNoteCapture();
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'device-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n0', pitch: 64, startBeat: 0, duration: 1, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 0,
                expression: { pressure: undefined, slide: undefined, pitchBend: undefined },
                sampleFrame: expect.any(Number),
                // No bend, so no range — this assertion keeps its original
                // exact shape rather than gaining a pinned fallback.
            });
        });
    });
});
