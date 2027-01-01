import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { prepareInitialMidiWindow } from '../prepareInitialMidiWindow';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

import type { SchedulerCancellation } from '../schedulerCancellation';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    it('prepares selected source for the first Yeast window and reads it again while rolling', async () => {
        const sourceClip = midiClip({ startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 });
        const track = midiTrack({ clips: [sourceClip], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': [{ id: 'ordinary-row', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                regionStartBeat: 0,
                regionEndBeat: 8,
                sourceStartBeat: 0,
                midiTakeId: 'selected',
                midiTakeRecordingPassIndex: 1,
                midiTakeSource: {
                    sourceClipId: 'clip-1',
                    sourceEntryBeat: 5,
                    sourceEndBeat: 9,
                    phaseHeadBeat: 0,
                    passLengthBeats: 4,
                    rows: {
                        notes: {
                            present: true,
                            value: [
                                {
                                    id: 'held-previous',
                                    pitch: 72,
                                    startBeat: 4.75,
                                    duration: 1,
                                    velocity: 100,
                                    recordingPassIndex: 0,
                                },
                                {
                                    id: 'selected-row',
                                    pitch: 67,
                                    startBeat: 5.5,
                                    duration: 1,
                                    velocity: 100,
                                    recordingPassIndex: 1,
                                },
                            ],
                        },
                        controlChanges: { present: false, value: [] },
                        pitchBends: { present: false, value: [] },
                    },
                },
            },
        ]);
        const cancellation: SchedulerCancellation = {
            generation: 1,
            discontinuityEpoch: 1,
            isCurrent: () => true,
            yeastRouteLineage: new Map(),
        };
        const prepared = await prepareInitialMidiWindow(0, 1, defaultTransportState, cancellation, {
            trackState: trackStore.value,
            midiState: midiStore.value,
            tempoState: tempoMapStore.value,
            isCurrent: () => true,
        });
        if (!prepared) {
            throw new Error('expected selected Yeast preparation');
        }
        expect(scheduleNote).not.toHaveBeenCalled();

        await scheduleMidiNotes(
            0,
            1,
            0,
            new Set<string>(),
            [],
            defaultTransportState,
            120,
            cancellation,
            false,
            prepared,
            0
        );
        await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120, cancellation);

        expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual([67, 67]);
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                clipId: 'clip-1',
                eventId: 'selected-row',
                absoluteOccurrenceIndex: 1,
            })
        );
    });

    it('counts a non-dyadic exact-multiple advance tolerantly through the live occurrence floor', async () => {
        // The live mirror of the offline twin's tolerant floor (#5198): 16.5
        // is exactly 15 × 1.1, but the correctly-rounded quotient sits one ulp
        // below the integer, so the raw floor counts 14 and the first
        // post-trim pass re-rolls a pass that had already sounded. The
        // segment shape below is the producing line's own input — a comp
        // segment whose source starts 16.5 beats before its window — read by
        // the real scheduler, so a revert of the live floor to the raw
        // quotient turns this red at 14.
        expect(16.5 / 1.1).toBeLessThan(15);
        const sourceClip = midiClip({ startBeat: 0, endBeat: 40, loopEnabled: true, loopLength: 1.1 });
        const track = midiTrack({ clips: [sourceClip] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [
                    { id: 'event-alpha', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100, probability: 50 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                startBeat: 16.5,
                endBeat: 19,
                regionStartBeat: 16.5,
                regionEndBeat: 19,
                sourceStartBeat: 0,
            },
        ]);

        await scheduleMidiNotes(16.5, 18, 16.5, new Set<string>(), [], defaultTransportState, 120);

        expect(shouldPlayMidiEvent).toHaveBeenCalledWith({
            projectProbabilitySeed: 0xdecafbad,
            clipId: 'clip-1',
            eventId: 'event-alpha',
            absoluteOccurrenceIndex: 15,
            probabilityPercent: 50,
        });
    });

    // §6 — A Yeast generator can emit notes for a clip that has none. Those
    // notes must be fully-specified MidiNotes, not malformed {} spreads.
    it('schedules well-formed notes when Yeast generates onto an empty clip (§6)', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        // Empty source clip — no authored notes.
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': [] } };

        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 } },
            { timeSamples: 48000, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalledWith(
            expect.objectContaining({
                rackId: 'y',
                routeId: 'track-1',
                trackId: 'track-1',
            })
        );

        // The generated note reaches the synth as a complete note built from the
        // default template (rather than being dropped or silently malformed).
        // scheduleNote(ctx, gain, pitch, time, duration, velocity, params, mpe, gain).
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        const call = vi.mocked(scheduleNote).mock.calls[0]!;
        expect(call[2]).toBe(64); // pitch from the generator
        expect(call[5]).toBe(90); // velocity carried through, not garbled
        // Probability defaults to 100 from the template, so the note is not gated out.
    });

    it('runs the Yeast block for a clip that has no note list, as for one with an empty list', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 } },
            { timeSamples: 48000, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalledWith(expect.objectContaining({ rackId: 'y', trackId: 'track-1' }));
        expect(scheduleNote).toHaveBeenCalledTimes(1);
    });
});
