import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { stopRecording, takeOwnsRecordingRoot } from '#/modules/Arrangement/useCases';
import { stopAudioRecording } from '#/modules/AudioEngine/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { getTransportState } from '../../../repositories/transport/getTransportState';
import { updateTransportState } from '../../../repositories/transport/updateTransportState';
import { recordingLifecycle } from '../recordingLifecycle';
import { stopActiveRecording } from '../stopActiveRecording';

// MIDI owns the overdub landings; Transport reads them through its use cases.
const overdub = vi.hoisted(() => {
    const state = { landing: null as Promise<void> | null, settled: 0 };
    return {
        state,
        land(landing: Promise<void>): void {
            const settle = (): void => {
                state.landing = null;
                state.settled += 1;
            };
            state.landing = landing.then(settle, settle);
        },
    };
});

vi.mock('#/modules/MIDI/useCases', () => ({
    captureEventPositionAt: () => {
        throw new Error('This manual stop fixture has no automatic MIDI capture position');
    },
    isOverdubLanding: () => overdub.state.landing !== null,
    countSettledOverdubPasses: () => overdub.state.settled,
    waitForOverdubLanding: async () => {
        await overdub.state.landing;
    },
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    stopRecording: vi.fn(),
    takeOwnsRecordingRoot: vi.fn(() => true),
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: vi.fn(() => null),
    getCompensationDelay: vi.fn(() => 0),
    getMixLatencySeconds: vi.fn(() => 0),
    getAudioContext: vi.fn(() => ({ currentTime: 0.2 })),
    stopAudioRecording: vi.fn(),
    releasePreparedAudioRecording: vi.fn(),
}));
vi.mock('../../../repositories/transport/getTransportState', () => ({
    getTransportState: vi.fn(),
}));
vi.mock('../../../repositories/transport/updateTransportState', () => ({
    updateTransportState: vi.fn(),
}));

describe('stopActiveRecording', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, isRecording: true });
        // restoreAllMocks wipes the factory default, so the owning-root default
        // is re-armed for every case; the refusal case overrides it.
        vi.mocked(takeOwnsRecordingRoot).mockReturnValue(true);
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
    });

    afterEach(() => {
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('does not count a settled take for a stop the root guard will refuse', async () => {
        // A take whose root was replaced mid-recording closes nothing (#5517):
        // counting it would owe the next project replacement a save for a take
        // this project never gained.
        activeRecordingRef.current = ['clip-1'];
        activeRecordingRef.capturedRootIdentity = 'replaced-root';
        vi.mocked(takeOwnsRecordingRoot).mockReturnValue(false);
        vi.mocked(stopRecording).mockResolvedValue('refused');
        vi.mocked(stopAudioRecording).mockResolvedValue(undefined);
        const before = recordingLifecycle.settledCommitCount;

        await stopActiveRecording();

        expect(stopRecording).toHaveBeenCalledTimes(1);
        expect(recordingLifecycle.settledCommitCount).toBe(before);
        activeRecordingRef.current = [];
        activeRecordingRef.capturedRootIdentity = null;
    });

    it('should clear a pending count-in timer exactly once when stopping recording', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, isRecording: false });
        const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
        const countInCallback = vi.fn();
        const startCountInTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout;
        const timerId = startCountInTimer(countInCallback, 1000);
        recordingLifecycle.setCountInTimerId(timerId);

        void stopActiveRecording();
        void stopActiveRecording();
        vi.advanceTimersByTime(1000);

        expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
        expect(countInCallback).not.toHaveBeenCalled();
        expect(stopAudioRecording).toHaveBeenCalledTimes(2);
        expect(stopRecording).toHaveBeenCalledTimes(2);
        expect(updateTransportState).not.toHaveBeenCalled();
    });

    it('should stop recording without clearing a timer when no count-in is pending', () => {
        const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

        void stopActiveRecording();

        expect(clearTimeoutSpy).not.toHaveBeenCalled();
        expect(stopAudioRecording).toHaveBeenCalledTimes(1);
        expect(stopRecording).toHaveBeenCalledTimes(1);
        expect(updateTransportState).toHaveBeenCalledWith({ isRecording: false });
    });

    it('invalidates a recorder start that is still pending', () => {
        const token = recordingLifecycle.beginPendingRecordingStart();

        void stopActiveRecording();

        expect(recordingLifecycle.ownsPendingRecordingStart(token)).toBe(false);
    });

    describe('closing a take', () => {
        afterEach(() => {
            activeRecordingRef.current = [];
            vi.mocked(stopRecording).mockReset();
            vi.mocked(stopAudioRecording).mockReset();
        });

        it('is registered as closing until the take it closes has committed, and counts that take', async () => {
            activeRecordingRef.current = ['clip-1'];
            const commit = Promise.withResolvers<'refused' | 'closed'>();
            vi.mocked(stopRecording).mockReturnValue(commit.promise);
            const settledBefore = recordingLifecycle.settledCommitCount;

            const stopping = stopActiveRecording();
            expect(recordingLifecycle.isClosingRecording()).toBe(true);
            expect(recordingLifecycle.settledCommitCount).toBe(settledBefore);

            commit.resolve('closed');
            await stopping;

            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            expect(recordingLifecycle.settledCommitCount).toBe(settledBefore + 1);
        });

        it('is registered as closing while the recorder flush is pending, even when no take was open', async () => {
            const flush = Promise.withResolvers<void>();
            vi.mocked(stopAudioRecording).mockReturnValueOnce(flush.promise);

            const stopping = stopActiveRecording();
            expect(recordingLifecycle.isClosingRecording()).toBe(true);

            flush.resolve();
            await stopping;
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
        });

        it('counts no take when no recording was open', async () => {
            const settledBefore = recordingLifecycle.settledCommitCount;

            await stopActiveRecording();

            expect(recordingLifecycle.settledCommitCount).toBe(settledBefore);
        });

        it('does not resolve a second stop before the first stop has closed the take', async () => {
            const flush = Promise.withResolvers<void>();
            vi.mocked(stopAudioRecording).mockReturnValueOnce(flush.promise).mockResolvedValue(undefined);
            let secondResolved = false;

            const first = stopActiveRecording();
            const second = stopActiveRecording().then(() => {
                secondResolved = true;
            });
            await vi.advanceTimersByTimeAsync(10);
            expect(secondResolved).toBe(false);

            flush.resolve();
            await Promise.all([first, second]);
            expect(secondResolved).toBe(true);
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
        });

        it('does not resolve before a punch-out commit in flight lands', async () => {
            const punchOutCommit = Promise.withResolvers<void>();
            recordingLifecycle.trackCommit(punchOutCommit.promise);
            let stopped = false;

            const stopping = stopActiveRecording().then(() => {
                stopped = true;
            });
            await vi.advanceTimersByTimeAsync(10);
            expect(stopped).toBe(false);

            punchOutCommit.resolve();
            await stopping;
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
        });

        it('does not resolve before an overdub pass the falling edge started has landed', async () => {
            const passLanding = Promise.withResolvers<void>();
            // The falling edge the stop writes is what starts the pass landing.
            vi.mocked(updateTransportState).mockImplementationOnce(() => {
                overdub.land(passLanding.promise);
            });
            let stopped = false;

            const stopping = stopActiveRecording().then(() => {
                stopped = true;
            });
            await vi.advanceTimersByTimeAsync(10);
            expect(stopped).toBe(false);
            expect(recordingLifecycle.isClosingRecording()).toBe(true);

            passLanding.resolve();
            await stopping;
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
        });

        it('resolves when the overdub pass the stop waited on was refused', async () => {
            const passLanding = Promise.withResolvers<void>();
            vi.mocked(updateTransportState).mockImplementationOnce(() => {
                overdub.land(passLanding.promise);
            });

            const stopping = stopActiveRecording();
            passLanding.reject(new Error('refused'));

            await expect(stopping).resolves.toBeUndefined();
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
        });

        it('rejects with its own failure and leaves nothing registered as closing', async () => {
            vi.mocked(stopAudioRecording).mockRejectedValueOnce(new Error('recorder flush failed'));

            await expect(stopActiveRecording()).rejects.toThrow('recorder flush failed');

            expect(recordingLifecycle.isClosingRecording()).toBe(false);
        });
    });
});
