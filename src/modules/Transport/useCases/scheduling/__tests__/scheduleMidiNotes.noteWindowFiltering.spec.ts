import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping, getSynthParamsForTrack } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    describe('note-window filtering', () => {
        it('bounds projection work for a dense non-looping clip', async () => {
            const track = midiTrack({ clips: [midiClip({ endBeat: 128 })] });
            const notes = Array.from({ length: 1_280 }, (_, index) => ({
                id: `n${index}`,
                pitch: 60,
                startBeat: index / 10,
                duration: index === 0 ? 128 : 0.05,
                velocity: 100,
            })).reverse();
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': notes } };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(30);
            expect(scheduleNote).toHaveBeenCalledTimes(10);
        });

        it('preserves persisted note order inside a bounded non-looping window', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        { id: 'late', pitch: 62, startBeat: 2, duration: 0.25, velocity: 100 },
                        { id: 'early', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 },
                        { id: 'middle', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100 },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            const projectedIds = vi.mocked(projectClipMidiEvents).mock.calls.map(([input]) => input.events[0]!.id);
            expect(projectedIds).toEqual(['late', 'early', 'middle']);
            expect(vi.mocked(scheduleNote).mock.calls.map((call) => call[2])).toEqual([62, 60, 61]);
        });

        it('projects only loop occurrences that intersect the scheduler window', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 128, loopEnabled: true, loopLength: 4 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'loop-note', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(1);
            expect(scheduleNote).toHaveBeenCalledTimes(1);
            expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
                expect.objectContaining({ eventId: 'loop-note', absoluteOccurrenceIndex: 16 })
            );
        });

        it('keeps tiny-loop projection bounded to the live scheduler window', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 10, loopEnabled: true, loopLength: 1 / 480 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'loop-note', pitch: 60, startBeat: 0, duration: 1 / 960, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(4, 4.01, 4, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(5);
            expect(scheduleNote).toHaveBeenCalledTimes(4);
        });

        it('bounds projection work for a dense looping clip', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 256, loopEnabled: true, loopLength: 128 })],
            });
            const notes = Array.from({ length: 1_280 }, (_, index) => ({
                id: `n${index}`,
                pitch: 60,
                startBeat: index / 10,
                duration: index === 0 ? 128 : 0.05,
                velocity: 100,
            })).reverse();
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': notes } };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(30);
            expect(scheduleNote).toHaveBeenCalledTimes(10);
        });

        it('bounds Yeast loop work while delivering the pass-head release in the window', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 128, loopEnabled: true, loopLength: 4 })],
                devices: [{ id: 'yeast-1', type: 'yeast' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'long-note', pitch: 60, startBeat: 3, duration: 2, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(4.5, 5.5, 4.5, new Set<string>(), [], defaultTransportState, 120);

            // The note at 3 runs a beat past each pass end; that beat is its own
            // note on the head of the same pass, released at 5 on the second
            // pass. Of the clip's 32 passes only that one and the one before it
            // (whose raw release at 5 the content query still offers; its note
            // ends at its own pass end and places nothing here) are evaluated.
            expect(vi.mocked(shouldPlayMidiEvent).mock.calls.map(([input]) => input.absoluteOccurrenceIndex)).toEqual([
                0, 1,
            ]);
            expect(processYeastMidi).toHaveBeenCalledTimes(1);
            expect(vi.mocked(processYeastMidi).mock.calls[0]![0].events).toEqual([
                expect.objectContaining({
                    noteInstanceId: 'live-yeast:track-1:clip-1:1:long-note:pass-head',
                    timePpq: 5,
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                }),
            ]);
        });

        it('retains a leading interval when the clip starts at the scheduler high-water mark', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 4, endBeat: 8 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'leading', pitch: 60, startBeat: -2, duration: 7, velocity: 100 }],
                },
            };
            vi.mocked(projectClipMidiEvents).mockImplementationOnce((input) =>
                input.events.map((event) => ({ ...event, startBeat: 4, duration: 1 }))
            );

            await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(1);
            expect(scheduleNote).toHaveBeenCalledTimes(1);
        });

        it('skips a note that sits behind the scheduler high-water mark', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100 }] },
            };

            // fromBeat is the high-water mark the previous window ended on: the
            // note at beat 1 was already emitted then, so it must not fire again
            // even though its clip still overlaps this window.
            await scheduleMidiNotes(2, 4, 2, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a note whose start beat is outside the [fromBeat, toBeat) window', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 8, endBeat: 12 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            // Note lands at beat 9; window is 0..4 ⇒ outside.
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
            expect(projectClipMidiEvents).not.toHaveBeenCalled();
            expect(getSynthParamsForTrack).not.toHaveBeenCalled();
            expect(ensureTrackStrip).not.toHaveBeenCalled();
            expect(resolveClipsWithComping).not.toHaveBeenCalled();
        });

        it('reuses an active-clip index instead of rescanning project-wide geometry', async () => {
            let geometryReads = 0;
            const clips = Array.from({ length: 2_048 }, (_, index) => {
                const startBeat = index * 2;
                const clip = midiClip({ id: `clip-${index}` });
                Object.defineProperties(clip, {
                    startBeat: {
                        enumerable: true,
                        get: () => {
                            geometryReads++;
                            return startBeat;
                        },
                    },
                    endBeat: {
                        enumerable: true,
                        get: () => {
                            geometryReads++;
                            return startBeat + 1;
                        },
                    },
                });
                return clip;
            });
            const track = midiTrack({ clips });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: {} };

            await scheduleMidiNotes(2_048, 2_049, 2_048, new Set<string>(), [], defaultTransportState, 120);
            geometryReads = 0;
            await scheduleMidiNotes(2_048, 2_049, 2_048, new Set<string>(), [], defaultTransportState, 120);

            expect(geometryReads).toBeLessThan(100);
            expect(resolveClipsWithComping).toHaveBeenLastCalledWith('track-1', [clips[1_024]]);
        });

        it('skips a clip whose loopLen collapses to <= 0 (startBeat === endBeat)', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 4, endBeat: 4 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a clip with no notes in the midi store', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: {} };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a non-midi clip and a muted clip', async () => {
            const track = midiTrack({
                clips: [
                    midiClip({ id: 'audio-clip', type: 'audio', muted: false }),
                    midiClip({ id: 'muted-clip', muted: true }),
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'audio-clip': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 }],
                    'muted-clip': [{ id: 'n2', pitch: 61, startBeat: 0, duration: 0.25, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a non-midi track kind and a muted track', async () => {
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ id: 'audio-trk', kind: 'audio' }), midiTrack({ id: 'muted-trk', muted: true })],
            };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('drops a note beyond the loop length on a non-looping iteration', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 0, endBeat: 2 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            // Note authored at startBeat 3 but loopLen=2 → 3 - 0 >= 2 ⇒ dropped.
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 3, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });
    });
});
