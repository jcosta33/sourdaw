import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { getChordAtBeat, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

import type { SchedulerCancellation } from '../schedulerCancellation';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    it('routes grooved generator notes by their final carrier and clips the note tail', async () => {
        const firstClip = midiClip({ id: 'clip-1', startBeat: 0, endBeat: 2 });
        const secondClip = midiClip({ id: 'clip-2', startBeat: 2.5, endBeat: 4 });
        const track = midiTrack({
            clips: [firstClip, secondClip],
            followChordTrack: true,
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': [], 'clip-2': [] } };
        vi.mocked(processYeastMidi).mockResolvedValue([
            {
                timeSamples: 42_000,
                timePpq: 1.75,
                kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 },
            },
            {
                timeSamples: 54_000,
                timePpq: 2.25,
                kind: { type: 'noteOn', channel: 0, note: 65, velocity: 80 },
            },
            { timeSamples: 72_000, timePpq: 3, kind: { type: 'noteOff', channel: 0, note: 65 } },
            { timeSamples: 120_000, timePpq: 5, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) =>
            events.map((event) => ({ ...event, startBeat: event.startBeat + 1 }))
        );

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(getChordAtBeat).toHaveBeenCalledWith(2.5);
        expect(getChordAtBeat).toHaveBeenCalledWith(2.75);
        expect(getChordAtBeat).not.toHaveBeenCalledWith(0);
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[4]).toBe(0.625);
    });

    it('pairs an equal-sample Note Off only when it follows the Note On in stable event order', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 } },
            { timeSamples: 24000, kind: { type: 'noteOff', channel: 0, note: 60 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]![4]).toBe(0);
    });

    it('does not pair an equal-sample Note Off that precedes its Note On', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOff', channel: 0, note: 60 } },
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]![4]).toBe(0.125);
    });

    it('preserves the ChordGenerator strum boundary when an off shares the latest on sample', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
            { timeSamples: 24240, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 100 } },
            { timeSamples: 24480, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 } },
            { timeSamples: 24480, kind: { type: 'noteOff', channel: 0, note: 60 } },
            { timeSamples: 24480, kind: { type: 'noteOff', channel: 0, note: 64 } },
            { timeSamples: 24480, kind: { type: 'noteOff', channel: 0, note: 67 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        const durationByPitch = new Map(vi.mocked(scheduleNote).mock.calls.map((call) => [call[2], call[4]] as const));
        expect(durationByPitch.get(60)).toBe(0);
        expect(durationByPitch.get(64)).toBeCloseTo(0.005, 12);
        expect(durationByPitch.get(67)).toBeCloseTo(0.01, 12);
    });

    it('drops transformed MIDI when the scheduler generation is cancelled during Yeast processing', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        };

        type YeastProcessResult = Awaited<ReturnType<typeof processYeastMidi>>;
        let resolveYeast!: (events: YeastProcessResult) => void;
        const pendingYeast = new Promise<YeastProcessResult>((resolve) => {
            resolveYeast = resolve;
        });
        vi.mocked(processYeastMidi).mockReturnValueOnce(pendingYeast);
        let current = true;
        const cancellation: SchedulerCancellation = {
            generation: 1,
            discontinuityEpoch: 1,
            isCurrent: () => current,
            yeastRouteLineage: new Map(),
        };

        const scheduling = scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);
        await Promise.resolve();
        expect(processYeastMidi).toHaveBeenCalledWith(
            expect.objectContaining({
                transport: expect.objectContaining({ discontinuityEpoch: 1 }),
            })
        );
        current = false;
        resolveYeast([
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 100 } },
            { timeSamples: 48000, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);

        await scheduling;

        expect(scheduleNote).not.toHaveBeenCalled();
    });

    // §2 — A looping Yeast clip must feed every visible iteration into one rack
    // transaction so stateful processors advance once per scheduler block.
    it('runs one Yeast rack pass containing every looping clip iteration (§2)', async () => {
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8, loopEnabled: true, loopLength: 2 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        // One source note at clip-relative beat 0 — it recurs at each loop iteration.
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        };

        // The processor echoes its input so route-preserved source notes can be
        // projected back through their owning iterations.
        let seenNoteOnSamples: number[] = [];
        const processYeast = vi.fn<typeof processYeastMidi>((input) => {
            const events = input.events;
            seenNoteOnSamples = events
                .filter((event) => event.kind.type === 'noteOn')
                .map((event) => event.timeSamples);
            return Promise.resolve([...events]);
        });
        vi.mocked(processYeastMidi).mockImplementation(processYeast);

        // clip endBeat 8, loopLength 2 => ceil(8/2) = 4 iterations.
        await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeast).toHaveBeenCalledTimes(1);
        expect(processYeast).toHaveBeenCalledWith(expect.objectContaining({ preserveInputTrackIds: true }));
        expect(seenNoteOnSamples).toEqual([0, 48000, 96000, 144000]);
    });

    it('schedules track-scoped generator output in a narrow later-loop window', async () => {
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8, loopEnabled: true, loopLength: 2 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            {
                timeSamples: 144000,
                timePpq: 6,
                trackId: 'track-1',
                kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 },
            },
            {
                timeSamples: 168000,
                timePpq: 7,
                trackId: 'track-1',
                kind: { type: 'noteOff', channel: 0, note: 64 },
            },
        ]);

        await scheduleMidiNotes(6, 8, 6, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalledTimes(1);
        expect(processYeastMidi).toHaveBeenCalledWith(
            expect.objectContaining({
                blockStartSamples: 144000,
                blockEndSamples: 192000,
                preserveInputTrackIds: true,
            })
        );
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        const scheduled = vi.mocked(scheduleNote).mock.calls[0]!;
        expect(scheduled[2]).toBe(64);
        expect(scheduled[3]).toBe(0);
        expect(scheduled[4]).toBe(0.5);
    });

    it('does not recarry delayed route-owned Yeast output onto a later occurrence', async () => {
        const routeId = 'live-yeast:track-1:clip-1:0';
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8, gain: 0.25, loopEnabled: true, loopLength: 2 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }],
            },
        };
        const cancellation = {
            generation: 1,
            discontinuityEpoch: 1,
            isCurrent: () => true,
            yeastRouteLineage: new Map(),
        };
        vi.mocked(processYeastMidi)
            .mockImplementationOnce(({ events }) => Promise.resolve([...events]))
            .mockResolvedValueOnce([
                {
                    timeSamples: 108_000,
                    timePpq: 4.5,
                    durationSamples: 12_000,
                    trackId: routeId,
                    noteInstanceId: `${routeId}:n0`,
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
            ]);

        await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);
        vi.mocked(scheduleNote).mockClear();
        await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120, cancellation);

        expect(scheduleNote).not.toHaveBeenCalled();
    });
});
