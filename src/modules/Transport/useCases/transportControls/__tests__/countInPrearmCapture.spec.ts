import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState, type TransportState } from '../../../models/TransportState';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { recordingLifecycle } from '../recordingLifecycle';
import { stopActiveRecording } from '../stopActiveRecording';
import { toggleRecording } from '../toggleRecording';

const mocks = vi.hoisted(() => ({
    prepareAudioRecording: vi.fn<(...args: unknown[]) => Promise<boolean>>(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn<(...args: unknown[]) => boolean>(() => true),
    releasePreparedAudioRecording: vi.fn<(...args: unknown[]) => void>(),
    startAudioRecording: vi.fn<(...args: unknown[]) => Promise<boolean>>(() => Promise.resolve(true)),
    stopAudioRecording: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    startPlayback: vi.fn<(onRoll?: (contextSeconds: number, beat: number) => void) => Promise<void>>(),
    startRecording: vi.fn<
        (anchorBeat?: number) => Array<{ id: string; trackId: string; startBeat: number; endBeat: number }>
    >((anchorBeat) => [{ id: 'clip-1', trackId: 'track-audio', startBeat: anchorBeat ?? 0, endBeat: anchorBeat ?? 0 }]),
    commitRecording: vi.fn(() => Promise.resolve()),
    discardRecording: vi.fn(),
    scheduleClick: vi.fn(),
    notifyUser: vi.fn(),
    getMixLatencySeconds: vi.fn(() => 0.015),
    transportState: { current: null as TransportState | null },
    tracks: [{ id: 'track-audio', name: 'Audio 1', kind: 'audio' as const, armed: true, inputId: 'mic-1' }],
    audioClock: { currentTime: 0, sampleRate: 48_000, baseLatency: 0.01, outputLatency: 0.005 },
    activeRecordingRef: { current: [] as string[], capturedRootIdentity: 'root-1' },
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    activeRecordingRef: mocks.activeRecordingRef,
    getTrackEligibility: () => ({ acceptsRecording: true }),
    isFrozenTrackRefusingRecording: () => false,
}));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getTrackStoreState: () => ({ tracks: mocks.tracks }),
    startRecording: (anchorBeat?: number) => {
        const clips = mocks.startRecording(anchorBeat);
        mocks.activeRecordingRef.current = clips.map((c) => c.id);
        return clips;
    },
    stopRecording: vi.fn(() => Promise.resolve('closed')),
    takeOwnsRecordingRoot: () => true,
    commitRecording: mocks.commitRecording,
    discardRecording: mocks.discardRecording,
    placeRecordingClipStart: vi.fn((_clipId: string, openingBeat: number) => openingBeat),
    admitRecordingCaptureClock: vi.fn(),
    observeRecordingPassEntry: vi.fn(),
    prepareRecoveredRecording: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    prepareAudioRecording: mocks.prepareAudioRecording,
    armPreparedAudioRecordingStart: mocks.armPreparedAudioRecordingStart,
    releasePreparedAudioRecording: mocks.releasePreparedAudioRecording,
    startAudioRecording: mocks.startAudioRecording,
    stopAudioRecording: mocks.stopAudioRecording,
    getMixLatencySeconds: mocks.getMixLatencySeconds,
    getCompensationDelay: vi.fn(() => 0),
    getAudioContext: () => mocks.audioClock,
    scheduleClick: mocks.scheduleClick,
    resumeEngine: vi.fn(() => Promise.resolve()),
    cacheAudioBuffer: vi.fn(),
    openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
    readAudioEngine: () => ({ beginAudioPreviewIntent: () => ({ release: vi.fn() }) }),
    createNativeRecordingCaptureClock: () => ({ last: null, read: () => ({ carrier: 'browser' as const }) }),
    ensureCachedAudioBuffersDurable: vi.fn(),
    stopAllScheduled: vi.fn(),
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    isOverdubLanding: () => false,
    countSettledOverdubPasses: () => 0,
    waitForOverdubLanding: () => Promise.resolve(),
}));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: () => 'root-1',
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../../repositories/transport/getTransportState', () => ({
    getTransportState: () => mocks.transportState.current,
}));
vi.mock('../../../repositories/transport/updateTransportState', () => ({
    updateTransportState: (patch: Partial<TransportState>) => {
        if (mocks.transportState.current) {
            mocks.transportState.current = { ...mocks.transportState.current, ...patch };
        }
    },
}));
vi.mock('../../ensureTrackStrips', () => ({
    ensureTrackStrips: () => ({ status: 'ready', externalPluginActivations: [] }),
}));
vi.mock('../startPlayback', () => ({ startPlayback: mocks.startPlayback }));

describe('count-in pre-arming and non-stalling capture', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        mocks.audioClock.currentTime = 0;
        mocks.activeRecordingRef.current = [];
        mocks.tracks = [{ id: 'track-audio', name: 'Audio 1', kind: 'audio', armed: true, inputId: 'mic-1' }];
        mocks.transportState.current = {
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 1,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 0,
        };
        mocks.startPlayback.mockImplementation(async (onRoll) => {
            onRoll?.(mocks.audioClock.currentTime, mocks.transportState.current?.playheadPosition ?? 0);
        });
        playheadClockRef.beat = 0;
        playheadClockRef.audioTimeSeconds = 0;
        playheadPositionRef.current = 0;
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
    });

    afterEach(() => {
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
        vi.useRealTimers();
    });

    it('prepares on count-in start, arms exact endTimeSec + latency frame, and rolls without stalling', async () => {
        toggleRecording();

        expect(mocks.prepareAudioRecording).toHaveBeenCalledExactlyOnceWith('track-audio', 'mic-1', {
            trackStopPrefix: true,
        });
        // 1 bar @ 120 BPM = 2.0 s; latency = 0.01 + 0.005 + 0.015 = 0.03 s -> frame = round(2.03 * 48000) = 97_440.
        expect(mocks.armPreparedAudioRecordingStart).toHaveBeenCalledExactlyOnceWith('track-audio', 97_440);
        expect(mocks.startAudioRecording).not.toHaveBeenCalled();

        mocks.audioClock.currentTime = 2.0;
        await vi.advanceTimersByTimeAsync(2000);

        expect(mocks.startAudioRecording).toHaveBeenCalledOnce();
        const observer = mocks.startAudioRecording.mock.calls[0]?.[3] as {
            startFrame?: number;
            allowLateStart?: true;
        };
        expect(observer.startFrame).toBe(97_440);
        expect(observer.allowLateStart).toBe(true);
        expect(mocks.startPlayback).toHaveBeenCalledOnce();
    });

    it('does not stall startPlayback when input opens late at count-in end and notifies user', async () => {
        const pendingStart = Promise.withResolvers<boolean>();
        let capturedTerminal: ((result: unknown) => void) | undefined;
        let capturedObserver: ((read: () => unknown) => void) | undefined;
        mocks.startAudioRecording.mockImplementationOnce((_trackId, onTerminal, _inputId, onCaptureClock) => {
            capturedTerminal = onTerminal as (result: unknown) => void;
            capturedObserver = onCaptureClock as (read: () => unknown) => void;
            return pendingStart.promise;
        });

        toggleRecording();
        mocks.audioClock.currentTime = 2.0;
        await vi.advanceTimersByTimeAsync(2000);

        // Transport rolls immediately at count-in end even though startAudioRecording has not resolved yet!
        expect(mocks.startPlayback).toHaveBeenCalledOnce();

        // Now input finally finishes opening 0.25 s late (at audioClock = 2.28 s -> origin 0.25 s = beat 0.5).
        capturedObserver?.(() => ({
            status: 'captured',
            contextSeconds: 2.28,
            capturedThroughContextSeconds: 3.28,
        }));
        pendingStart.resolve(true);
        await Promise.resolve();

        capturedTerminal?.({
            kind: 'completed',
            buffer: { duration: 1.0 } as AudioBuffer,
            sampleZeroContextFrame: Math.round(2.28 * 48_000),
            sampleRate: 48_000,
        });

        await vi.waitFor(() => expect(mocks.commitRecording).toHaveBeenCalledOnce());
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Audio input opened late — the take starts where audio capture began.',
            'warning'
        );
        expect(mocks.commitRecording).toHaveBeenCalledWith(
            expect.objectContaining({
                startBeat: expect.closeTo(0.5, 6),
                endBeat: expect.closeTo(2.5, 6),
            }),
            expect.objectContaining({ mediaOriginSeconds: expect.closeTo(0.25, 6) }),
            expect.any(Object)
        );
    });

    it('notifies user immediately before the take and cancels count-in when input preparation fails', async () => {
        mocks.prepareAudioRecording.mockRejectedValueOnce(new Error('microphone unavailable'));

        toggleRecording();

        await vi.waitFor(() =>
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Unable to prepare audio input during count-in. Check the selected audio input.',
                'error'
            )
        );
        expect(mocks.releasePreparedAudioRecording).toHaveBeenCalledOnce();
        expect(recordingLifecycle.countInTimerId).toBeNull();

        mocks.audioClock.currentTime = 2.0;
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.startPlayback).not.toHaveBeenCalled();
        expect(mocks.startAudioRecording).not.toHaveBeenCalled();
    });

    it('releases prepared audio input when count-in is cancelled via stopActiveRecording', async () => {
        toggleRecording();
        expect(recordingLifecycle.countInTimerId).not.toBeNull();

        await stopActiveRecording();

        expect(mocks.releasePreparedAudioRecording).toHaveBeenCalledOnce();
        expect(recordingLifecycle.countInTimerId).toBeNull();
    });
});
