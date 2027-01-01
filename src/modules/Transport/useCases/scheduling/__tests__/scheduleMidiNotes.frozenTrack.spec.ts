import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { scheduleNote } from '#/modules/Synth/useCases';

import {
    midiClip,
    midiTrack,
    registerScheduledSourceMock,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';
import { scheduleFrozenTrack } from '../scheduleFrozenTrack';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    it('schedules a frozen MIDI track once per playback session, not on every tick', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };

        // Two consecutive scheduler ticks over the same frozen track. The whole
        // frozen buffer is scheduled in one shot, so the second tick must not
        // layer another copy (the audio path dedups via scheduledFrozenTracks).
        const scheduledFrozenTracks = new Set<string>();
        await scheduleMidiNotes(0, 4, 0, scheduledFrozenTracks, [], defaultTransportState, 120);
        await scheduleMidiNotes(0.2, 4.2, 0.2, scheduledFrozenTracks, [], defaultTransportState, 120);

        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(1);
    });

    // Regression (PR #514 review): the dedup Set was keyed by track.id only, so
    // an unfreeze → refreeze within one session (new frozenBufferId, same id)
    // kept the old dedup entry and the refrozen track stayed silent until the
    // next session. The key must include the buffer id so a refreeze reschedules.
    it('reschedules a frozen MIDI track after an unfreeze → refreeze with a new buffer within the session', async () => {
        (midiStore as { value: unknown }).value = { notesByClipId: {} };
        const scheduledFrozenTracks = new Set<string>();

        const frozenV1 = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [frozenV1] };
        await scheduleMidiNotes(0, 4, 0, scheduledFrozenTracks, [], defaultTransportState, 120);
        // Next tick, same buffer: still deduped.
        await scheduleMidiNotes(0.2, 4.2, 0.2, scheduledFrozenTracks, [], defaultTransportState, 120);
        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(1);

        // Refreeze mid-session: same track.id, new frozen render. The dedup
        // entry for buffer 1 must not suppress scheduling buffer 2.
        const frozenV2 = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-2' },
        });
        (trackStore as { value: unknown }).value = { tracks: [frozenV2] };
        await scheduleMidiNotes(0.4, 4.4, 0.4, scheduledFrozenTracks, [], defaultTransportState, 120);

        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(2);
        expect(scheduledFrozenTracks.has('track-1:frozen-buffer-1')).toBe(true);
        expect(scheduledFrozenTracks.has('track-1:frozen-buffer-2')).toBe(true);
    });

    // #4784 review — nothing observed the frozen path's fifth argument, so the
    // wiring `floorsToWindowStart ? fromBeat : null` could silently collapse to
    // either side: a wrap emission must pass the window's first beat (the floor
    // holds the whole-arrangement buffer until it is due), and a steady-state
    // emission must pass null (a late join starts immediately with due
    // content).
    it('passes the window start to the frozen path on a wrap emission and null on a steady-state one', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };

        // Wrap emission: the window opens at loopStart while the playhead
        // stands negative-phase before it — the seam handover shape.
        await scheduleMidiNotes(
            4,
            12,
            3.8,
            new Set<string>(),
            [],
            { ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 },
            120
        );
        expect(vi.mocked(scheduleFrozenTrack).mock.calls[0]?.[4]).toBe(4);

        // Steady-state emission: the window opens one look-ahead ahead of the
        // playhead, so the frozen buffer must not be floored.
        await scheduleMidiNotes(7.9, 8, 6, new Set<string>(), [], defaultTransportState, 120);
        expect(vi.mocked(scheduleFrozenTrack).mock.calls[1]?.[4]).toBeNull();
    });

    // A frozen MIDI track first becoming schedulable mid-handover (a frozen
    // buffer whose cache lookup lands on a seam tick) must floor like the
    // clip twin: the playhead sits below loopStart while a seam is pending,
    // so an unfloored join would sound pre-loop content under the dying pass.
    it('passes the window start to the frozen path when the track first becomes schedulable mid-handover', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };

        const previousPendingSeam = schedulerSession.pendingSeam;
        schedulerSession.pendingSeam = {
            seamAudioTime: 10.1,
            destinationBeat: 4,
            endBeat: 12,
            anchorAudioTime: 10,
            anchorPosition: 11.9,
        };
        try {
            await scheduleMidiNotes(
                4.05,
                12,
                3.8,
                new Set<string>(),
                [],
                { ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 },
                120
            );
        } finally {
            schedulerSession.pendingSeam = previousPendingSeam;
        }

        expect(vi.mocked(scheduleFrozenTrack).mock.calls[0]?.[4]).toBe(4.05);
    });

    // audit MD-6 — the built-in synth voice is a bare oscillator written into
    // the strip. Its handle used to be discarded, so neither transport stop nor
    // a panic could silence it before its programmed stop time.
    it('registers a scheduled built-in synth voice so a stop or panic can silence it', async () => {
        const voice = { stop: vi.fn() } as unknown as OscillatorNode & { _env: GainNode };
        vi.mocked(scheduleNote).mockReturnValueOnce(voice);
        const track = midiTrack({ clips: [midiClip()] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }] },
        };

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(registerScheduledSourceMock).toHaveBeenCalledExactlyOnceWith(voice);
    });
});
