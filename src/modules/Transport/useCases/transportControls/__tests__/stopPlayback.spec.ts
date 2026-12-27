import { describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { stopAllScheduled, stopNativeLiveGraphSession } from '#/modules/AudioEngine/useCases';
import { panicCrumbs } from '#/modules/Crumbs/useCases';
import { resetMidiState } from '#/modules/MIDI/useCases';
import { yeastPanic } from '#/modules/Yeast/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { getTransportState } from '../../../repositories/transport/getTransportState';
import { updateTransportState } from '../../../repositories/transport/updateTransportState';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { stopPlayheadScheduler } from '../../playheadScheduler/stopPlayheadScheduler';
import { notePanicParticipants } from '../notePanicParticipants';
import { stopActiveRecording } from '../stopActiveRecording';
import { stopPlayback } from '../stopPlayback';

// The MIDI barrel is mocked whole here, so the composition root's registrar
// cannot load; the participants it registers are filled directly, with the
// Yeast panic this spec doubles.
notePanicParticipants.configure({ settleGeneratedNotes: yeastPanic, voiceReleases: [panicCrumbs] });

const previewIntents = vi.hoisted(() => {
    let exclusive: AbortController | null = null;
    let ordinarySignal: AbortSignal | null = null;
    return {
        get ordinarySignal() {
            return ordinarySignal;
        },
        beginExclusive() {
            const controller = new AbortController();
            exclusive = controller;
            return { signal: controller.signal, release: () => controller.abort('released') };
        },
        beginOrdinary() {
            const previous = exclusive;
            exclusive = null;
            previous?.abort('preempted');
            const controller = new AbortController();
            ordinarySignal = controller.signal;
            return { signal: controller.signal, release: () => controller.abort('released') };
        },
        reset() {
            exclusive?.abort('reset');
            exclusive = null;
        },
    };
});
vi.mock('../../playheadScheduler/stopPlayheadScheduler', () => ({
    stopPlayheadScheduler: vi.fn(),
}));
const audioEngine = vi.hoisted(() => ({
    beginAudioPreviewIntent: previewIntents.beginOrdinary,
    beginExclusiveAudioPreviewIntent: previewIntents.beginExclusive,
    setTransportInfo: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    AudioEngineToken: audioEngine,
    getAudioContext: vi.fn(() => ({ currentTime: 1, sampleRate: 48000 })),
    stopAllScheduled: vi.fn(),
    stopNativeLiveGraphSession: vi.fn(() => Promise.resolve({ outcome: 'declined', reason: 'no session' })),
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    captureEventPositionAt: vi.fn(),
    resetMidiState: vi.fn(),
    adaptGrooveTemplateForConsumer: vi.fn(),
    getGrooveTemplate: vi.fn(),
    getScopedGrooveAssignment: vi.fn(),
    getScopedGrooveConsumerId: vi.fn(),
    getStraightGrooveTemplateId: vi.fn(),
    markGrooveTemplateProjectWrite: vi.fn(),
    restoreGrooveAssignment: vi.fn(),
}));
vi.mock('#/modules/Yeast/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/useCases')>()),
    yeastPanic: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../../repositories/transport/getTransportState', () => ({
    getTransportState: vi.fn(),
}));
vi.mock('../../../repositories/transport/updateTransportState', () => ({
    updateTransportState: vi.fn(),
}));
vi.mock('../stopActiveRecording', () => ({
    stopActiveRecording: vi.fn(),
}));

describe('stopPlayback', () => {
    beforeEach(() => {
        previewIntents.reset();
        vi.mocked(stopPlayheadScheduler).mockClear();
        vi.mocked(stopAllScheduled).mockClear();
        vi.mocked(resetMidiState).mockClear();
        vi.mocked(yeastPanic).mockClear();
        vi.mocked(getTransportState).mockClear();
        vi.mocked(updateTransportState).mockClear();
        vi.mocked(stopActiveRecording).mockClear();
        vi.mocked(stopNativeLiveGraphSession).mockClear();
        vi.mocked(audioEngine.setTransportInfo).mockClear();
        playheadPositionRef.current = 0;
        playheadWrapCountRef.current = 0;
    });

    it('publishes isPlaying: false and resting position to audioEngine.setTransportInfo on stop', async () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 120,
            loopStart: 4,
            loopEnd: 8,
            isLooping: true,
            playheadPosition: 6,
        });

        await stopPlayback();

        expect(audioEngine.setTransportInfo).toHaveBeenCalledWith(
            4, // resting position at loopStart
            2, // 4 beats at 120 BPM = 2 seconds
            120,
            false,
            4,
            8,
            true
        );
    });

    it('retires an exclusive preview before the pending recording flush begins', () => {
        const events: string[] = [];
        const exclusive = previewIntents.beginExclusive();
        exclusive.signal.addEventListener('abort', () => events.push('preview-abort'));
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, isPlaying: true });
        vi.mocked(stopActiveRecording).mockImplementationOnce(() => {
            expect(previewIntents.ordinarySignal?.aborted).toBe(true);
            events.push('recording-flush');
            return new Promise<void>(() => undefined);
        });

        void stopPlayback();

        expect(exclusive.signal.aborted).toBe(true);
        expect(events).toEqual(['preview-abort', 'recording-flush']);
    });

    it('tells the native engine playback stopped, at the beat the playhead came to rest on', () => {
        // A loop region parks the playhead on the loop start, so stop rests at
        // beat 4 — two seconds at 120 BPM. A native engine that never hears the
        // stop keeps its own `is_playing` true and runs the topology forever.
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 6,
        });

        void stopPlayback();

        expect(stopNativeLiveGraphSession).toHaveBeenCalledWith({ positionSeconds: 2 });
    });

    it('stops the transport whatever the native engine answers, because it is not the audible path', async () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            loopStart: 0,
            loopEnd: 0,
            playheadPosition: 5,
        });
        vi.mocked(stopNativeLiveGraphSession).mockRejectedValue(new Error('addon crashed'));
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

        await stopPlayback();

        expect(stopPlayheadScheduler).toHaveBeenCalled();
        // The rejection is caught and reported rather than left unhandled: an
        // addon that cannot answer must not take the transport down with it.
        await vi.waitFor(() => {
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({ message: expect.stringContaining('failed to stop') })
            );
        });
        warn.mockRestore();
    });

    it('should stop playback and reset playhead when no loop region', () => {
        const update = vi.fn();
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            loopStart: 0,
            loopEnd: 0,
            playheadPosition: 5,
        });
        vi.mocked(updateTransportState).mockImplementation(update);

        void stopPlayback();

        expect(stopPlayheadScheduler).toHaveBeenCalled();
        expect(yeastPanic).toHaveBeenCalledWith(48000);
        expect(update).toHaveBeenCalledWith({ isPlaying: false, isRecording: false, playheadPosition: 0 });
        expect(playheadPositionRef.current).toBe(0);
    });

    it('should begin recording teardown before Yeast and engine teardown', () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: true,
        });
        const order: string[] = [];
        vi.mocked(stopActiveRecording).mockImplementation(() => {
            order.push('stopActiveRecording');
            return Promise.resolve();
        });
        vi.mocked(yeastPanic).mockImplementation(() => {
            order.push('yeastPanic');
            return Promise.resolve();
        });
        vi.mocked(stopPlayheadScheduler).mockImplementation(() => {
            order.push('stopPlayheadScheduler');
        });

        void stopPlayback();

        expect(stopActiveRecording).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['stopActiveRecording', 'yeastPanic', 'stopPlayheadScheduler']);
    });

    it('waits for both recorder and Yeast teardown after applying Stop synchronously', async () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
        });
        let finishRecordingStop: (() => void) | undefined;
        let finishYeastStop: (() => void) | undefined;
        vi.mocked(stopActiveRecording).mockReturnValueOnce(
            new Promise<void>((resolve) => {
                finishRecordingStop = resolve;
            })
        );
        vi.mocked(yeastPanic).mockReturnValueOnce(
            new Promise<void>((resolve) => {
                finishYeastStop = resolve;
            })
        );
        let settled = false;

        const stopping = stopPlayback().then(() => {
            settled = true;
            return undefined;
        });
        expect(updateTransportState).toHaveBeenCalledWith({
            isPlaying: false,
            isRecording: false,
            playheadPosition: 0,
        });
        await Promise.resolve();

        expect(stopActiveRecording).toHaveBeenCalledOnce();
        expect(settled).toBe(false);
        const finish = finishRecordingStop;
        if (!finish) {
            throw new Error('Expected recorder teardown to be pending');
        }
        finish();
        await Promise.resolve();
        expect(settled).toBe(false);
        const finishYeast = finishYeastStop;
        if (!finishYeast) {
            throw new Error('Expected Yeast teardown to be pending');
        }
        finishYeast();
        await stopping;
        expect(settled).toBe(true);
    });

    it('rejects teardown completion without rolling back the synchronously applied Stop', async () => {
        const failure = new Error('recording flush failed');
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            playheadPosition: 5,
        });
        vi.mocked(stopActiveRecording).mockRejectedValueOnce(failure);

        const stopping = stopPlayback();

        expect(updateTransportState).toHaveBeenCalledWith({
            isPlaying: false,
            isRecording: false,
            playheadPosition: 0,
        });
        await expect(stopping).rejects.toBe(failure);
    });

    it('should jump playhead to loop start when a loop is defined', () => {
        const update = vi.fn();
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 6,
        });
        vi.mocked(updateTransportState).mockImplementation(update);

        void stopPlayback();

        expect(update).toHaveBeenCalledWith({ isPlaying: false, isRecording: false, playheadPosition: 4 });
        expect(playheadPositionRef.current).toBe(4);
    });

    it('checks the current state after scheduler teardown before suppressing a resting write', async () => {
        let current = { ...defaultTransportState, isPlaying: false, playheadPosition: 0 };
        vi.mocked(getTransportState).mockImplementation(() => current);
        vi.mocked(stopPlayheadScheduler).mockImplementationOnce(() => {
            current = { ...current, playheadPosition: 2 };
        });

        await stopPlayback();

        expect(updateTransportState).toHaveBeenCalledWith({
            isPlaying: false,
            isRecording: false,
            playheadPosition: 0,
        });
    });

    it('returns the recording flush without touching transport when no transport state exists', async () => {
        // The transport store is the public read contract; an absent snapshot
        // means there is nothing to halt. The recording flush (count-in cancel +
        // active recording teardown) must still run.
        vi.mocked(getTransportState).mockReturnValue(null);
        vi.mocked(stopActiveRecording).mockResolvedValue(undefined);

        const result = stopPlayback();

        expect(stopPlayheadScheduler).not.toHaveBeenCalled();
        expect(stopAllScheduled).not.toHaveBeenCalled();
        expect(resetMidiState).not.toHaveBeenCalled();
        expect(updateTransportState).not.toHaveBeenCalled();
        await expect(result).resolves.toBeUndefined();
    });

    it('double-stops an idle playhead at loop start back to zero (DAW standard UX)', () => {
        // Already stopped (isPlaying:false) and sitting exactly at loopStart:
        // a second stop press jumps the playhead to 0.
        const update = vi.fn();
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 4,
        });
        vi.mocked(updateTransportState).mockImplementation(update);

        void stopPlayback();

        expect(update).toHaveBeenCalledWith({ isPlaying: false, isRecording: false, playheadPosition: 0 });
        expect(playheadPositionRef.current).toBe(0);
    });

    it('keeps the playhead at loop start when stopped but playhead is not at loop start', () => {
        // Stopped, with a loop, but playhead is elsewhere: jump to loop start.
        const update = vi.fn();
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 6,
        });
        vi.mocked(updateTransportState).mockImplementation(update);

        void stopPlayback();

        expect(update).toHaveBeenCalledWith({ isPlaying: false, isRecording: false, playheadPosition: 4 });
    });

    it('drops the dead roll wrap count beside the resting epoch write', () => {
        // The resting epoch ends the roll whose wraps the count holds. A parked
        // capture reads the store, never the count — the zero keeps the dead
        // count from standing beside the freshly written position until the
        // next play resets it beside its own epoch write.
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            loopStart: 0,
            loopEnd: 0,
            playheadPosition: 5,
        });
        playheadWrapCountRef.current = 2;

        void stopPlayback();

        expect(updateTransportState).toHaveBeenCalledWith({
            isPlaying: false,
            isRecording: false,
            playheadPosition: 0,
        });
        expect(playheadWrapCountRef.current).toBe(0);
    });
});
