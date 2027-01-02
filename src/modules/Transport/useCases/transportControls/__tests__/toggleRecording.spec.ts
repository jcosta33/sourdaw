import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { prepareRecoveredRecording } from '#/modules/Arrangement/useCases';
import { readNativeClapAuxReturnRecordingRefusal } from '#/modules/AudioEngine/stores';
import { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';

import { secondsBetweenBeats, type TempoChange } from '../../../models/TempoMap';
import { type TimeSignatureChange } from '../../../models/TimeSignatureMap';
import { defaultTransportState } from '../../../models/TransportState';
import { getTransportState } from '../../../repositories/transport/getTransportState';
import { updateTransportState } from '../../../repositories/transport/updateTransportState';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { recordingStartStore } from '../../../stores/recordingStartStore';
import { recoveredRecordingsScanState } from '../../../stores/recoveredRecordingsStore';
import { executePlayheadSeek } from '../executePlayheadSeek';
import { recordingLifecycle } from '../recordingLifecycle';
import { resolveRollStartBeat } from '../resolveRollStartBeat';
import { toggleRecording } from '../toggleRecording';

import type { EnsureTrackStripsResult } from '../../ensureTrackStrips';

type TestRecordingBuffer = {
    duration: number;
};

type TestRecordingClip = {
    id: string;
    trackId: string;
    startBeat: number;
    endBeat: number;
    audioBufferId?: string;
};

type TestRecordedCapture = {
    provisionalStartBeat: number;
    mediaOriginSeconds: number;
    sourceContextOriginSeconds: number;
};

type TestTrack = {
    id: string;
    kind: 'audio' | 'midi' | 'vca';
    armed: boolean;
    frozen?: boolean;
};

type TestTrackState = {
    tracks: TestTrack[];
};

const armedAudioTrack = (): TestTrack[] => [{ id: 'track-audio', kind: 'audio', armed: true }];

type TestRecordingPartialReason =
    'storage-write-failed' | 'ring-overrun' | 'worker-crash' | 'worker-error' | 'flush-timeout';

type TestRecordingResult =
    | { kind: 'completed'; buffer: TestRecordingBuffer; sampleZeroContextFrame: number; sampleRate: number }
    | {
          kind: 'partial';
          buffer: TestRecordingBuffer;
          sampleZeroContextFrame: number | null;
          sampleRate: number;
          frameCount: number;
          reason: TestRecordingPartialReason;
          detail?: string;
          finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
      }
    | { kind: 'failed'; reason: string };

type StartAudioRecording = (trackId: string, callback: (result: TestRecordingResult) => void) => Promise<boolean>;

const mocks = vi.hoisted(() => {
    const timeSignatureMapStore: { value: { changes: TimeSignatureChange[] } | null } = { value: { changes: [] } };
    const tempoMapStore: { value: { changes: unknown[] } | null } = { value: { changes: [] } };
    return {
        tempoMapStore,
        scheduleClick: vi.fn<(...args: unknown[]) => void>(),
        resumeEngine: vi.fn<() => Promise<void>>(),
        notifyUser: vi.fn<(...args: unknown[]) => void>(),
        ensureTrackStrips: vi.fn<() => EnsureTrackStripsResult>(() => ({
            status: 'ready',
            externalPluginActivations: [],
        })),
        getAudioContext: vi.fn<() => { currentTime: number; baseLatency: number; outputLatency: number }>(),
        getTrackStoreState: vi.fn<() => TestTrackState | null>(() => ({ tracks: [] })),
        commitRecording: vi.fn<
            (
                clip: TestRecordingClip,
                capture?: TestRecordedCapture,
                options?: { shouldExecute?: () => boolean }
            ) => Promise<void>
        >(() => Promise.resolve()),
        discardRecording: vi.fn<(clipId: string) => boolean>(() => true),
        startRecording: vi.fn<(atBeat?: number) => TestRecordingClip[]>(() => []),
        startPlayback: vi.fn<(onRoll?: (contextSeconds: number, beat: number) => void) => Promise<void>>(),
        stopActiveRecording: vi.fn<() => Promise<void>>(),
        cacheAudioBuffer: vi.fn<(input: { buffer: TestRecordingBuffer; bufferId: string }) => string>(),
        retainHeldBuffer: vi.fn<(id: string) => void>(),
        releaseHeldBuffers: vi.fn<() => void>(),
        startAudioRecording: vi.fn<StartAudioRecording>(),
        stopAudioRecording: vi.fn<() => Promise<void>>(),
        getCompensationDelay: vi.fn<(trackId: string) => number>(() => 0),
        getMixLatencySeconds: vi.fn<() => number>(() => 0),
        timeSignatureMapStore,
        // The seek-during-count-in case imports the real `executePlayheadSeek`,
        // whose collaborators stay mocked here like every other side effect.
        stopAllScheduled: vi.fn<() => void>(),
        repositionNativeLiveGraphSession: vi.fn<() => Promise<unknown>>(),
        resetMidiState: vi.fn<() => void>(),
        startPlayheadScheduler: vi.fn<() => void>(),
        stopPlayheadScheduler: vi.fn<() => void>(),
        panicYeastRuntime: vi.fn<() => Promise<void>>(),
    };
});
const previewIntents = vi.hoisted(() => {
    let exclusive: AbortController | null = null;
    let ordinarySignal: AbortSignal | null = null;
    let restoration: Promise<void> | undefined;
    return {
        get ordinarySignal() {
            return ordinarySignal;
        },
        /** The output restoration an aborted exclusive preview leaves pending; the next ordinary intent waits on it. */
        holdRestoration(held: Promise<void> | undefined) {
            restoration = held;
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
            return { signal: controller.signal, release: () => controller.abort('released'), ready: restoration };
        },
        reset() {
            exclusive?.abort('reset');
            exclusive = null;
            restoration = undefined;
        },
    };
});

vi.mock('../../../repositories/transport/getTransportState', () => ({
    getTransportState: vi.fn(),
}));
vi.mock('../../../repositories/transport/updateTransportState', () => ({
    updateTransportState: vi.fn(),
}));
vi.mock('../../../stores/timeSignatureMapStore', () => ({
    timeSignatureMapStore: mocks.timeSignatureMapStore,
}));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: mocks.tempoMapStore,
}));

vi.mock('../../ensureTrackStrips', () => ({ ensureTrackStrips: mocks.ensureTrackStrips }));
vi.mock('../startPlayback', () => ({
    startPlayback: async (onRoll?: (contextSeconds: number, beat: number) => void) => {
        let rolled = false;
        await mocks.startPlayback((contextSeconds, beat) => {
            rolled = true;
            onRoll?.(contextSeconds, beat);
        });
        if (rolled) {
            return;
        }
        const state = getTransportState();
        if (state) {
            playheadClockRef.beat = resolveRollStartBeat(state, mocks.timeSignatureMapStore.value?.changes ?? []);
            playheadClockRef.audioTimeSeconds = mocks.getAudioContext().currentTime;
            onRoll?.(playheadClockRef.audioTimeSeconds, playheadClockRef.beat);
        }
    },
}));
vi.mock('../stopActiveRecording', () => ({
    stopActiveRecording: mocks.stopActiveRecording,
}));
vi.mock('../panicYeastRuntime', () => ({ panicYeastRuntime: mocks.panicYeastRuntime }));
vi.mock('../../playheadScheduler/startPlayheadScheduler', () => ({
    startPlayheadScheduler: mocks.startPlayheadScheduler,
}));
vi.mock('../../playheadScheduler/stopPlayheadScheduler', () => ({
    stopPlayheadScheduler: mocks.stopPlayheadScheduler,
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    prepareRecoveredRecording: vi.fn(),
    admitRecordingCaptureClock: vi.fn(),
    observeRecordingPassEntry: vi.fn(),
    getTrackStoreState: mocks.getTrackStoreState,
    commitRecording: mocks.commitRecording,
    placeRecordingClipStart: vi.fn((_clipId: string, openingBeat: number) => openingBeat),
    startRecording: mocks.startRecording,
    discardRecording: mocks.discardRecording,
}));
vi.mock('#/modules/AudioEngine/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/stores')>()),
    readNativeClapAuxReturnRecordingRefusal: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: vi.fn(() => null),
    ensureCachedAudioBuffersDurable: vi.fn(),
    createNativeRecordingCaptureClock: () => ({ last: null, read: () => ({ carrier: 'browser' as const }) }),
    AudioEngineToken: {
        beginAudioPreviewIntent: previewIntents.beginOrdinary,
        beginExclusiveAudioPreviewIntent: previewIntents.beginExclusive,
        setTransportInfo: vi.fn(),
    },
    readAudioEngine: () => ({
        beginAudioPreviewIntent: previewIntents.beginOrdinary,
        beginExclusiveAudioPreviewIntent: previewIntents.beginExclusive,
        setTransportInfo: vi.fn(),
    }),
    resumeEngine: mocks.resumeEngine,
    getAudioContext: mocks.getAudioContext,
    scheduleClick: mocks.scheduleClick,
    cacheAudioBuffer: mocks.cacheAudioBuffer,
    openCachedAudioBufferHold: () => ({ retain: mocks.retainHeldBuffer, release: mocks.releaseHeldBuffers }),
    startAudioRecording: mocks.startAudioRecording,
    stopAudioRecording: mocks.stopAudioRecording,
    prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn(() => true),
    releasePreparedAudioRecording: vi.fn(),
    getCompensationDelay: mocks.getCompensationDelay,
    getMixLatencySeconds: mocks.getMixLatencySeconds,
    stopAllScheduled: mocks.stopAllScheduled,
    repositionNativeLiveGraphSession: mocks.repositionNativeLiveGraphSession,
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    resetMidiState: mocks.resetMidiState,
    isOverdubLanding: () => false,
    countSettledOverdubPasses: () => 0,
    waitForOverdubLanding: () => Promise.resolve(),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    // The recording terminal's root-identity witness reads one function; these
    // specs exercise no branch machinery, so the identity never moves.
    captureProjectRootIdentity: () => 'root-identity',
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

describe('toggleRecording', () => {
    // The count-in's boundary lives on the audio clock (the same clock the
    // clicks are scheduled on), so tests that exercise the armed start must
    // advance `currentTime` alongside the fake wall timers.
    const audioClock = { currentTime: 0, baseLatency: 0, outputLatency: 0 };
    let sampleZeroFrame = 0;

    function publishPlaybackClock(beat: number): void {
        playheadClockRef.beat = beat;
        playheadClockRef.audioTimeSeconds = audioClock.currentTime;
        playheadPositionRef.current = beat;
    }

    function elapse(ms: number): void {
        audioClock.currentTime += ms / 1000;
        vi.advanceTimersByTime(ms);
    }

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getMixLatencySeconds.mockReturnValue(0);
        vi.mocked(readNativeClapAuxReturnRecordingRefusal).mockReturnValue(null);
        previewIntents.reset();
        vi.useFakeTimers();
        mocks.panicYeastRuntime.mockResolvedValue(undefined);
        // resumeEngine returns Promise<void>; default to resolved so the `.catch`
        // chain in the count-in path has a thenable.
        mocks.resumeEngine.mockResolvedValue(undefined);
        mocks.ensureTrackStrips.mockReturnValue({ status: 'ready', externalPluginActivations: [] });
        sampleZeroFrame = 0;
        mocks.startAudioRecording.mockImplementation(() => {
            sampleZeroFrame = Math.round(audioClock.currentTime * 48000);
            return Promise.resolve(true);
        });
        mocks.stopAudioRecording.mockResolvedValue(undefined);
        // `startPlayback` resolves when the transport has actually rolled, and
        // the recording path waits on it; the default here is a roll that
        // costs nothing.
        mocks.startPlayback.mockImplementation(async (onRoll) => {
            onRoll?.(audioClock.currentTime, 0);
        });
        mocks.stopActiveRecording.mockImplementation(() => {
            recordingLifecycle.cancelPendingRecordingStart();
            const timerId = recordingLifecycle.countInTimerId;
            if (timerId !== null) {
                clearTimeout(timerId);
            }
            recordingLifecycle.setCountInTimerId(null);
            return Promise.resolve();
        });
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
        audioClock.currentTime = 0;
        audioClock.baseLatency = 0;
        audioClock.outputLatency = 0;
        publishPlaybackClock(0);
        mocks.getAudioContext.mockReturnValue(audioClock);
        // clearAllMocks keeps return values, so a track snapshot an earlier test
        // installed would otherwise leak into every later one through the
        // recorder-start await.
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        mocks.timeSignatureMapStore.value = { changes: [] };
        mocks.tempoMapStore.value = { changes: [] };
    });

    afterEach(() => {
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
        vi.useRealTimers();
    });

    it('should not change transport when state is missing', () => {
        const update = vi.fn<typeof updateTransportState>();
        vi.mocked(getTransportState).mockReturnValue(null);
        vi.mocked(updateTransportState).mockImplementation(update);

        toggleRecording();

        expect(update).not.toHaveBeenCalled();
    });

    it('keeps recording admission held until the active take publishes', async () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState, isPlaying: true });
        const transitions: string[] = [];
        const observe = recordingStartStore.subscribe((pending) => {
            if (pending === false) {
                transitions.push('pending released');
            }
        });
        vi.mocked(updateTransportState).mockImplementationOnce(() => {
            transitions.push('recording published');
        });
        try {
            toggleRecording();
            await vi.waitFor(() => expect(updateTransportState).toHaveBeenCalledWith({ isRecording: true }));
            expect(transitions).toEqual(['recording published', 'pending released']);
        } finally {
            observe();
        }
    });

    it.each(['pending', 'engaged'] as const)(
        'lets Record cancel a %s start despite a native disconnect hold',
        (phase) => {
            vi.mocked(readNativeClapAuxReturnRecordingRefusal).mockReturnValue('CLAP return disconnect is in progress');
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isRecording: phase === 'engaged',
            });
            if (phase === 'pending') {
                recordingLifecycle.beginPendingRecordingStart();
            }

            toggleRecording();

            expect(mocks.stopActiveRecording).toHaveBeenCalledOnce();
            expect(readNativeClapAuxReturnRecordingRefusal).not.toHaveBeenCalled();
            expect(mocks.startAudioRecording).not.toHaveBeenCalled();
        }
    );

    it('retires an exclusive preview before a pending recording admission', () => {
        const events: string[] = [];
        const exclusive = previewIntents.beginExclusive();
        exclusive.signal.addEventListener('abort', () => events.push('preview-abort'));
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        mocks.startAudioRecording.mockImplementationOnce(() => {
            expect(previewIntents.ordinarySignal?.aborted).toBe(true);
            events.push('recording-admission');
            return new Promise<boolean>(() => undefined);
        });

        toggleRecording();

        expect(exclusive.signal.aborted).toBe(true);
        expect(events).toEqual(['preview-abort', 'recording-admission']);
    });

    describe('count-in while an exclusive preview owns the listening output', () => {
        const countInTransport = () =>
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: true,
                countInBars: 1,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 0,
            });

        it('ends the preview before the first count-in click is scheduled', () => {
            const events: string[] = [];
            previewIntents.beginExclusive().signal.addEventListener('abort', () => events.push('preview-abort'));
            mocks.scheduleClick.mockImplementation(() => events.push('click'));
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            countInTransport();

            toggleRecording();

            expect(events).toEqual(['preview-abort', 'click', 'click', 'click', 'click']);
        });

        it('schedules no click until the preview output is restored, then counts in from that moment', async () => {
            const restored = Promise.withResolvers<void>();
            const exclusive = previewIntents.beginExclusive();
            previewIntents.holdRestoration(restored.promise);
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            countInTransport();
            audioClock.currentTime = 1;

            toggleRecording();

            expect(exclusive.signal.aborted).toBe(true);
            expect(mocks.scheduleClick).not.toHaveBeenCalled();
            audioClock.currentTime = 1.25;
            restored.resolve();
            await vi.waitFor(() => expect(mocks.scheduleClick).toHaveBeenCalledTimes(4));
            expect(mocks.scheduleClick.mock.calls.map((call) => call[0])).toEqual([1.25, 1.75, 2.25, 2.75]);
        });

        it('still counts in, with a warning, when the preview output could not be restored', async () => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
            previewIntents.beginExclusive();
            previewIntents.holdRestoration(Promise.reject(new Error('restore refused')));
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            countInTransport();

            toggleRecording();
            await vi.waitFor(() => expect(mocks.scheduleClick).toHaveBeenCalledTimes(4));

            expect(warn).toHaveBeenCalledOnce();
        });

        it('a Record press during the restoration wait cancels the count-in instead of stacking a second one', async () => {
            const restored = Promise.withResolvers<void>();
            previewIntents.beginExclusive();
            previewIntents.holdRestoration(restored.promise);
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            countInTransport();

            toggleRecording();
            toggleRecording();
            restored.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(mocks.stopActiveRecording).toHaveBeenCalledOnce();
            expect(mocks.scheduleClick).not.toHaveBeenCalled();
        });
    });

    it('should count in using the resolved meter at the playhead, not the flat numerator', () => {
        // Flat numerator is 4, but a 3/4 change lands at the record point (beat 12).
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        mocks.timeSignatureMapStore.value = {
            changes: [{ id: 'ts-1', beat: 12, numerator: 3, denominator: 4 }],
        };
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 2,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 12,
        });

        toggleRecording();

        // 2 bars * 3 beats/bar (resolved at beat 12) = 6 clicks, not 8.
        expect(mocks.scheduleClick).toHaveBeenCalledTimes(6);
    });

    it('should count in at the tempo the tempo map gives the record point, not the base tempo', async () => {
        // Base tempo 120, but the map halves it to 60 exactly where recording
        // begins. The count-in has to hand the musician the pulse the recording
        // will keep, so its beats are one second apart, not half a second.
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        mocks.tempoMapStore.value = {
            changes: [{ id: 'tempo-1', beat: 8, tempo: 60, curve: 'instant' }],
        };
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 1,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 8,
        });

        toggleRecording();

        expect(mocks.scheduleClick.mock.calls.map((call) => call[0])).toEqual([0, 1, 2, 3]);
        // The count-in lasts a full four seconds; the base tempo gave two.
        elapse(3999);
        expect(mocks.startRecording).not.toHaveBeenCalled();
        elapse(1);
        // The take opens after the recorder start answers, so the assertion
        // must wait out the microtask the await introduces.
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalled());
    });

    it('does not engage a recording when the only armed track froze during the count-in (#7239)', async () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'track-midi', kind: 'midi', armed: true }] });
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 1,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 0,
        });

        toggleRecording();
        // The track freezes while the count-in runs, so no take can open on it.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-midi', kind: 'midi', armed: true, frozen: true }],
        });
        elapse(2000);

        await vi.waitFor(() =>
            expect(mocks.notifyUser).toHaveBeenCalledWith('Unfreeze the track to record on it.', 'warning')
        );
        expect(mocks.startRecording).toHaveBeenCalledOnce();
        expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
        expect(mocks.startPlayback).not.toHaveBeenCalled();
    });

    it('should count a compound meter in its own beat unit rather than in quarter notes', async () => {
        // 6/8 at 120 BPM: six eighth notes span three quarter notes, so the bar
        // lasts 1.5 s and each click is 0.25 s apart. Reading the numerator as a
        // count of quarter notes stretched the count-in to 3 s — a bar and a half
        // of the music it was counting in.
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 1,
            tempo: 120,
            timeSignatureNumerator: 6,
            timeSignatureDenominator: 8,
            playheadPosition: 0,
        });

        toggleRecording();

        expect(mocks.scheduleClick.mock.calls.map((call) => call[0])).toEqual([0, 0.25, 0.5, 0.75, 1, 1.25]);
        // Only the bar's first beat is accented.
        expect(mocks.scheduleClick.mock.calls.map((call) => call[1])).toEqual([
            true,
            false,
            false,
            false,
            false,
            false,
        ]);
        elapse(1499);
        expect(mocks.startRecording).not.toHaveBeenCalled();
        elapse(1);
        // The take opens after the recorder start answers, so the assertion
        // must wait out the microtask the await introduces.
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalled());
    });

    it('surfaces a failed engine resume during count-in instead of swallowing it', async () => {
        // The microtask-based `.catch` needs real timers to flush.
        vi.useRealTimers();
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        mocks.resumeEngine.mockRejectedValue(new Error('resume blocked'));
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 1,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 0,
        });

        toggleRecording();

        // Count-in clicks are still scheduled (resume is best-effort), but the
        // rejection is not dropped — the user is warned to re-arm.
        expect(mocks.scheduleClick).toHaveBeenCalled();
        await vi.waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('suspended'), 'warning');
        });
    });

    it('should fall back to the flat numerator when there is no time-sig change at the playhead', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        mocks.timeSignatureMapStore.value = { changes: [] };
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 1,
            timeSignatureNumerator: 5,
            timeSignatureDenominator: 4,
            playheadPosition: 0,
        });

        toggleRecording();

        // 1 bar * 5 beats/bar = 5 clicks.
        expect(mocks.scheduleClick).toHaveBeenCalledTimes(5);
    });

    it('should cache recorded audio through the AudioEngine use case with a generated recording id', async () => {
        const recording_clip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 10,
            endBeat: 10,
        };
        const recorded_buffer = { duration: 2 };
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recording_clip]);
        publishPlaybackClock(recording_clip.startBeat);

        toggleRecording();

        await vi.waitFor(() => {
            expect(mocks.startRecording).toHaveBeenCalledOnce();
        });

        const recording_callback = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!recording_callback) {
            throw new Error('Expected recording callback to be registered');
        }

        recording_callback({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: recorded_buffer,
        });

        expect(mocks.cacheAudioBuffer).toHaveBeenCalledWith({
            buffer: recorded_buffer,
            bufferId: expect.stringMatching(/^rec-/),
        });

        const cached_buffer_id = mocks.cacheAudioBuffer.mock.calls[0]?.[0].bufferId;
        if (!cached_buffer_id) {
            throw new Error('Expected recording buffer id to be cached');
        }

        await Promise.resolve();

        const clip_update = mocks.commitRecording.mock.calls[0]?.[0];
        if (!clip_update) {
            throw new Error('Expected the recording clip to be committed');
        }

        expect(clip_update).toEqual({
            ...recording_clip,
            audioBufferId: cached_buffer_id,
            startBeat: 10,
            endBeat: 14,
        });

        // A delivered take is kept, with only the browser capture limit notice.
        expect(mocks.discardRecording).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Browser recording in Arrangement captures one input channel per audio track.',
            'info'
        );
    });

    it('holds the take resident from before its cache write until its commit settles (#6003)', async () => {
        const recording_clip = { id: 'clip-held', trackId: 'track-audio', startBeat: 10, endBeat: 10 };
        let settleCommit = (): void => undefined;
        mocks.commitRecording.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    settleCommit = resolve;
                })
        );
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'track-audio', kind: 'audio', armed: true }] });
        mocks.startRecording.mockReturnValue([recording_clip]);
        publishPlaybackClock(recording_clip.startBeat);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
        const recording_callback = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!recording_callback) {
            throw new Error('Expected recording callback to be registered');
        }
        recording_callback({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });

        const cached_buffer_id = mocks.cacheAudioBuffer.mock.calls[0]?.[0].bufferId;
        expect(mocks.retainHeldBuffer).toHaveBeenCalledExactlyOnceWith(cached_buffer_id);
        expect(mocks.retainHeldBuffer.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.cacheAudioBuffer.mock.invocationCallOrder[0]!
        );
        await vi.waitFor(() => expect(mocks.commitRecording).toHaveBeenCalledOnce());
        expect(mocks.releaseHeldBuffers).not.toHaveBeenCalled();

        settleCommit();
        await vi.waitFor(() => expect(mocks.releaseHeldBuffers).toHaveBeenCalledOnce());
    });

    it.each([
        { runtime: 'native', rollAnchor: 10.08, expectedStartBeat: 3.8 },
        { runtime: 'browser with a future anchor', rollAnchor: 10.18, expectedStartBeat: 3.6 },
    ])(
        'places a take opened from Stop against its admitted $runtime anchor',
        async ({ rollAnchor, expectedStartBeat }) => {
            // The capture is open before the transport is asked to roll, and on a
            // desktop build the roll waits for the native session — 80 ms here. So
            // the buffer's first sample predates the anchor beat by that wait on top
            // of the 20 ms of hardware latency: at 120 BPM, 4 - (0.02 + 0.08) * 2.
            const recordingClip = {
                id: 'clip-recording',
                trackId: 'track-audio',
                startBeat: 4,
                endBeat: 4,
            };
            audioClock.currentTime = 10;
            audioClock.baseLatency = 0.02;
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                playheadPosition: 4,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
                tempo: 120,
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
            });
            mocks.startRecording.mockReturnValue([recordingClip]);
            mocks.startPlayback.mockImplementation((onRoll) =>
                Promise.resolve().then(() => {
                    audioClock.currentTime = 10.08;
                    onRoll?.(rollAnchor, 4);
                })
            );

            toggleRecording();
            await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
            await vi.waitFor(() => expect(audioClock.currentTime).toBeCloseTo(10.08, 9));
            const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
            if (!captured) {
                throw new Error('Expected recording callback to be registered');
            }
            captured({
                kind: 'completed',
                sampleZeroContextFrame: sampleZeroFrame,
                sampleRate: 48000,
                buffer: { duration: 2 },
            });
            await vi.waitFor(() => expect(mocks.commitRecording).toHaveBeenCalledOnce());
            const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
            if (!clipUpdate) {
                throw new Error('Expected the recording clip to be committed');
            }
            expect(clipUpdate.startBeat).toBeCloseTo(expectedStartBeat, 9);
        }
    );

    it('hands the commit the media origin its takes are placed against', async () => {
        // The recorder minted every take against the record point (beat 4); the
        // first sample sits 0.1 s earlier, which at 120 BPM is 0.2 beats.
        const recordingClip = { id: 'clip-recording', trackId: 'track-audio', startBeat: 4, endBeat: 4 };
        audioClock.currentTime = 10;
        audioClock.baseLatency = 0.1;
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);
        publishPlaybackClock(recordingClip.startBeat);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });
        await vi.waitFor(() => expect(mocks.commitRecording).toHaveBeenCalledOnce());

        const capture = mocks.commitRecording.mock.calls[0]?.[1];
        expect(capture).toEqual({
            provisionalStartBeat: 4,
            mediaOriginSeconds: expect.any(Number),
            sourceContextOriginSeconds: 9.9,
            sourceDurationSeconds: 2,
        });
        expect(mocks.commitRecording.mock.calls[0]?.[2]?.shouldExecute?.()).toBe(true);
        expect(capture?.mediaOriginSeconds).toBeCloseTo(secondsBetweenBeats([], 0, 3.8, 120), 9);
    });

    it('places a take stopped inside the hold against the clock at its stop', async () => {
        // Record pressed again while the roll is still being waited for stops
        // the take from inside the hold, so the finaliser runs before the roll
        // has answered. The wait it has to charge is the whole one so far —
        // 50 ms here — on top of the 20 ms of hardware latency: at 120 BPM,
        // 4 - (0.02 + 0.05) * 2.
        const recordingClip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 4,
            endBeat: 4,
        };
        audioClock.currentTime = 10;
        audioClock.baseLatency = 0.02;
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);
        // The roll never answers, which is what the stop lands inside of.
        mocks.startPlayback.mockReturnValue(new Promise<void>(() => {}));

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        // The stop, 50 ms into a hold that is still open.
        audioClock.currentTime = 10.05;
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });
        await Promise.resolve();

        const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
        if (!clipUpdate) {
            throw new Error('Expected the recording clip to be committed');
        }
        expect(clipUpdate.startBeat).toBeCloseTo(3.86, 9);
    });

    it('places a take engaged mid-play on hardware latency alone, with no roll to wait for', async () => {
        // Record engaged while the transport is already rolling never calls
        // `startPlayback`, so there is no wait to subtract: the placement is
        // just the 20 ms of hardware latency — 4 - 0.02 * 2 at 120 BPM.
        const recordingClip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 4,
            endBeat: 4,
        };
        audioClock.currentTime = 10;
        audioClock.baseLatency = 0.02;
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);
        publishPlaybackClock(recordingClip.startBeat);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
        expect(mocks.startPlayback).not.toHaveBeenCalled();

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });
        await Promise.resolve();

        const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
        if (!clipUpdate) {
            throw new Error('Expected the recording clip to be committed');
        }
        expect(clipUpdate.startBeat).toBeCloseTo(3.96, 9);
    });

    it('sizes a take by the active tempo map rather than the base tempo', async () => {
        // Base tempo 120, but the map governing where the take lands runs 60:
        // four seconds of captured audio span four beats under the map, not the
        // eight the base tempo claims.
        const tempoMapChanges: TempoChange[] = [{ id: 'tempo-1', beat: 0, tempo: 60, curve: 'instant' }];
        mocks.tempoMapStore.value = { changes: tempoMapChanges };
        const recordingClip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 0,
            endBeat: 0,
        };
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 4 },
        });
        await Promise.resolve();

        const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
        if (!clipUpdate) {
            throw new Error('Expected the recording clip to be committed');
        }
        const updated = clipUpdate;
        expect(updated.startBeat).toBe(0);
        expect(updated.endBeat).toBe(4);
    });

    it('integrates a take across a tempo change piecewise from its capture start', async () => {
        // The take opens at beat 2 under 120 BPM and the map drops to 60 at
        // beat 4. Four seconds of audio covers beats 2→4 (one second) plus
        // three beats of 60 BPM, ending at beat 7 — not the 10 the flat base
        // tempo produces, and not 2 + 4 + 4 either, which would ignore that the
        // first second of material ran twice as fast.
        const tempoMapChanges: TempoChange[] = [
            { id: 'tempo-1', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tempo-2', beat: 4, tempo: 60, curve: 'instant' },
        ];
        mocks.tempoMapStore.value = { changes: tempoMapChanges };
        const recordingClip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 2,
            endBeat: 2,
        };
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);
        publishPlaybackClock(recordingClip.startBeat);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 4 },
        });
        await Promise.resolve();

        const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
        if (!clipUpdate) {
            throw new Error('Expected the recording clip to be committed');
        }
        const updated = clipUpdate;
        expect(updated.startBeat).toBe(2);
        expect(updated.endBeat).toBe(7);
        // The span the take covers, integrated through the same map, is the
        // source's own duration: the clip bounds hold exactly the material.
        expect(secondsBetweenBeats(tempoMapChanges, 2, 7, 120)).toBeCloseTo(4, 9);
    });

    it('converts the pre-roll wait through the active tempo map', async () => {
        // The stopped-transport placement again — 20 ms of hardware latency plus
        // the 80 ms roll wait — but under a 60 BPM map the 0.1 s pre-roll costs
        // 0.1 beats, not the 0.2 the base 120 claims, and the two-second buffer
        // spans two beats: 3.9 to 5.9, not 3.8 to 7.8.
        mocks.tempoMapStore.value = {
            changes: [{ id: 'tempo-1', beat: 0, tempo: 60, curve: 'instant' }],
        };
        const recordingClip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 4,
            endBeat: 4,
        };
        audioClock.currentTime = 10;
        audioClock.baseLatency = 0.02;
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            playheadPosition: 4,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);
        // The roll costs 80 ms of audio time, charged when it reports back.
        mocks.startPlayback.mockImplementation((onRoll) =>
            Promise.resolve().then(() => {
                audioClock.currentTime = 10.08;
                onRoll?.(10.08, 4);
            })
        );

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startPlayback).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(audioClock.currentTime).toBeCloseTo(10.08, 9));
        // The wait is measured on the tick after the roll reports back.
        await Promise.resolve();
        await Promise.resolve();

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });
        await Promise.resolve();

        const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
        if (!clipUpdate) {
            throw new Error('Expected the recording clip to be committed');
        }
        expect(clipUpdate.startBeat).toBeCloseTo(3.9, 9);
        expect(clipUpdate.endBeat).toBeCloseTo(5.9, 9);
    });

    it('tells the musician and retires the provisional take when a capture fails', async () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([
            { id: 'clip-recording', trackId: 'track-audio', startBeat: 10, endBeat: 10 },
        ]);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
        const recordingCallback = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!recordingCallback) {
            throw new Error('Expected recording callback to be registered');
        }

        recordingCallback({ kind: 'failed', reason: 'worker-error' });

        // The failure is surfaced instead of swallowed, the empty provisional
        // clip is retired from the arrangement, and nothing buffer-shaped is
        // cached or written into it. The same-root arm of the notice is pinned
        // exactly: the ternary's other arm claims a branch move that never
        // happened here.
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Recording failed — the partial take was discarded. Check your audio input and try again.',
            'error'
        );
        expect(mocks.discardRecording).toHaveBeenCalledWith('clip-recording');
        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(mocks.commitRecording).not.toHaveBeenCalled();
    });

    it('surfaces a capture failure without retiring when the take clip does not exist yet', async () => {
        // The terminal callback can race ahead of `startRecording` populating
        // the clip list. There is nothing to retire, but the musician is still
        // told why the take never appeared.
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startAudioRecording).toHaveBeenCalledOnce());
        const recordingCallback = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!recordingCallback) {
            throw new Error('Expected recording callback to be registered');
        }

        recordingCallback({ kind: 'failed', reason: 'flush-timeout' });

        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Recording failed'), 'error');
        expect(mocks.discardRecording).not.toHaveBeenCalled();
    });

    it('does not create recording state when an audio recorder cannot start', async () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startAudioRecording.mockResolvedValueOnce(false);

        toggleRecording();

        await vi.waitFor(() => {
            expect(mocks.stopAudioRecording).toHaveBeenCalledOnce();
        });
        expect(mocks.startRecording).not.toHaveBeenCalled();
        expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
        expect(mocks.startPlayback).not.toHaveBeenCalled();
    });

    it('says the input failed and stops cleanly when an audio recorder start rejects', async () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startAudioRecording.mockRejectedValueOnce(new Error('microphone permission denied'));

        toggleRecording();

        await vi.waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Unable to start recording. Check the selected audio input.',
                'error'
            );
        });
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.stopAudioRecording).toHaveBeenCalledOnce();
        expect(mocks.startRecording).not.toHaveBeenCalled();
        expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
        expect(mocks.startPlayback).not.toHaveBeenCalled();
    });

    it('stays quiet when a superseded recorder start rejects after recording is toggled again', async () => {
        const start = Promise.withResolvers<boolean>();
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startAudioRecording.mockReturnValueOnce(start.promise);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startAudioRecording).toHaveBeenCalledOnce());
        toggleRecording();
        expect(mocks.stopActiveRecording).toHaveBeenCalledOnce();

        const loggedErrors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        try {
            start.reject(new Error('microphone permission denied'));
            // The failure is logged once the start settles; the superseded
            // admission then returns before any notice or cleanup.
            await vi.waitFor(() =>
                expect(loggedErrors).toHaveBeenCalledWith(
                    expect.objectContaining({ message: 'Audio recording failed to start' })
                )
            );
        } finally {
            loggedErrors.mockRestore();
        }

        expect(mocks.startRecording).not.toHaveBeenCalled();
        expect(mocks.stopAudioRecording).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('cancels a pending recorder start when recording is toggled again', async () => {
        let finishStart: ((started: boolean) => void) | undefined;
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startAudioRecording.mockReturnValueOnce(
            new Promise<boolean>((resolve) => {
                finishStart = resolve;
            })
        );

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startAudioRecording).toHaveBeenCalledOnce());
        toggleRecording();

        expect(mocks.stopActiveRecording).toHaveBeenCalledOnce();
        expect(mocks.startAudioRecording).toHaveBeenCalledOnce();

        const finish = finishStart;
        if (!finish) {
            throw new Error('Expected recording start to be pending');
        }
        finish(true);
        await Promise.resolve();

        expect(mocks.startRecording).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Unable to start'), 'error');
    });

    it('stops the active recording when toggled while already recording', () => {
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isRecording: true,
        });

        toggleRecording();

        expect(mocks.stopActiveRecording).toHaveBeenCalledOnce();
        expect(mocks.startAudioRecording).not.toHaveBeenCalled();
    });

    it('punch-in rolls the transport and leaves the record window to the scheduler', async () => {
        // Record arms the punch: the transport rolls and the region governs
        // both ends. Opening a recording here would anchor it at the playhead
        // rather than punchInBeat and fail the scheduler's punch-in gate
        // (`!isRecording`), so its punch-out branch would never fire either.
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            punchInEnabled: true,
            punchInBeat: 4,
            punchOutBeat: 12,
            countInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

        toggleRecording();

        await vi.waitFor(() => {
            expect(mocks.startPlayback).toHaveBeenCalledOnce();
        });
        expect(mocks.startAudioRecording).not.toHaveBeenCalled();
        expect(mocks.startRecording).not.toHaveBeenCalled();
        expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
    });

    it('count-in uses safe defaults when the time-sig store and metronome volume are absent', () => {
        // A null time-sig store must fall back to an empty change list (flat meter),
        // and a null metronome volume must fall back to 0.5 — otherwise the count-in
        // would schedule nothing or click silently.
        mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
        mocks.timeSignatureMapStore.value = null;
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: false,
            isRecording: false,
            countInEnabled: true,
            countInBars: 1,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 0,
            metronomeVolume: null as unknown as number,
        });

        toggleRecording();

        // 1 bar * 4 beats/bar = 4 clicks, each at the safe 0.5 volume.
        expect(mocks.scheduleClick).toHaveBeenCalledTimes(4);
        for (const call of mocks.scheduleClick.mock.calls) {
            expect(call[2]).toBe(0.5);
        }
    });

    it('refuses to record — without throwing — when the track store snapshot is null', async () => {
        // A null track store degrades to "no armed take target is knowable"
        // rather than throwing on the optional-chain; the admission guard
        // refuses the gesture and warns, and nothing recording-shaped starts.
        // Punch is off here: this case is about the null store, and an armed
        // punch region hands the record window to the scheduler.
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            punchInEnabled: false,
            countInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue(null);

        toggleRecording();

        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('No track is armed'), 'warning');
        expect(mocks.startRecording).not.toHaveBeenCalled();
        expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
    });

    it('ignores a recorder callback that fires before the record clip is assigned', async () => {
        // The buffer-ready callback can race ahead of startRecording() populating
        // the clip list. The `if (recClip)` guard must keep it a no-op rather than
        // caching a buffer for a clip that does not exist yet. Punch off: this
        // case is about the callback race, not the punch region.
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            punchInEnabled: false,
            countInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startAudioRecording.mockReturnValueOnce(
            // Resolve immediately so beginActualRecording proceeds, but the
            // buffer-ready callback is invoked before startRecording() populates clips.
            Promise.resolve(true)
        );

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startAudioRecording).toHaveBeenCalledOnce());

        // clips is assigned only after startRecording(); invoke the captured
        // callback while it is still the initial empty list.
        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });

        expect(mocks.cacheAudioBuffer).not.toHaveBeenCalled();
    });

    it('keeps captured origin while placement falls back to 120 bpm for a null transport snapshot', async () => {
        // Sample origin stays at admission's 60 BPM beat 10 (second 10).
        // A null placement snapshot still uses 120 BPM to place the captured
        // two seconds: the clip ends at beat 24, without retiming its source.
        const recordingClip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 10,
            endBeat: 10,
        };
        // Punch off: this case is about the tempo fallback, not the punch region.
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            tempo: 60,
            isPlaying: true,
            isRecording: false,
            punchInEnabled: false,
            countInEnabled: false,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);
        publishPlaybackClock(recordingClip.startBeat);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());

        // Now null the transport snapshot so the callback reads the 120 fallback.
        vi.mocked(getTransportState).mockReturnValue(null);

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });
        await Promise.resolve();

        const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
        if (!clipUpdate) {
            throw new Error('Expected the recording clip to be committed');
        }
        expect(clipUpdate.endBeat).toBe(24);
        expect(mocks.commitRecording.mock.calls[0]?.[1]?.mediaOriginSeconds).toBe(10);
    });

    describe('recording admission (#3679)', () => {
        // Without the admission guard, Record with nothing armed would engage a
        // recording transport with no take target: no armed tracks, no recorder,
        // `isRecording: true`, playback rolling. The guard refuses the gesture
        // with arm-a-track guidance instead.
        it('refuses the record gesture with arm guidance when no track is armed', async () => {
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            toggleRecording();

            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('No track is armed'), 'warning');
            expect(mocks.startAudioRecording).not.toHaveBeenCalled();
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
            expect(mocks.startPlayback).not.toHaveBeenCalled();
        });

        it('refuses the count-in before any click when no track is armed', () => {
            // Counting in for a take that cannot exist is the same defect one
            // count earlier: the admission guard runs ahead of the click
            // scheduling.
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: true,
                countInBars: 1,
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            toggleRecording();

            expect(mocks.scheduleClick).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('No track is armed'), 'warning');
        });

        it('refuses when the only armed track cannot take a recording', () => {
            // `startRecording` opens take clips on armed tracks whose
            // eligibility accepts recording — a vca is never one, so an armed
            // vca is still an empty take list.
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-vca', kind: 'vca', armed: true }],
            });

            toggleRecording();

            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('No track is armed'), 'warning');
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
        });

        it('refuses when the only armed track is frozen, since a take on it would be silent (#7239)', () => {
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-midi', kind: 'midi', armed: true, frozen: true }],
            });

            toggleRecording();

            expect(mocks.notifyUser).toHaveBeenCalledWith('Unfreeze the track to record on it.', 'warning');
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
        });

        it('starts hardware capture only for the armed audio track that is not frozen (#7239)', async () => {
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: true,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    { id: 'track-frozen', kind: 'audio', armed: true, frozen: true },
                    { id: 'track-live', kind: 'audio', armed: true },
                ],
            });

            toggleRecording();

            await vi.waitFor(() => expect(mocks.startAudioRecording).toHaveBeenCalledOnce());
            expect(mocks.startAudioRecording.mock.calls[0]?.[0]).toBe('track-live');
        });

        it('admits recording with a single armed MIDI track — takes are not audio-only', async () => {
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: true,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-midi', kind: 'midi', armed: true }],
            });

            toggleRecording();

            await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('No track is armed'), 'warning');
            expect(updateTransportState).toHaveBeenCalledWith({ isRecording: true });
        });

        it('engages an overdub that opens no new clip on an unfrozen armed MIDI track (#7239)', async () => {
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: true,
                isRecording: false,
                overdubEnabled: true,
                countInEnabled: false,
                punchInEnabled: false,
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-midi', kind: 'midi', armed: true }],
            });
            // An overdub records into the existing clip, so `startRecording` opens none.
            mocks.startRecording.mockReturnValue([]);

            toggleRecording();

            await vi.waitFor(() => expect(updateTransportState).toHaveBeenCalledWith({ isRecording: true }));
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });
    });

    describe('count-in recording start anchored on the audio clock', () => {
        // 1 bar of 4/4 at 120 BPM: the count-in spans 2 s of audio time. Armed
        // with the clock at 10 s, the boundary sits at 12 s on that clock and
        // the take must open on the playhead beat the count-in led to (8).
        function armOneBarCountIn(): void {
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: true,
                countInBars: 1,
                tempo: 120,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 8,
            });
            audioClock.currentTime = 10;
            toggleRecording();
        }

        it('opens the take on the count-in boundary beat when the wake-up slips within tolerance', async () => {
            armOneBarCountIn();

            // The main thread wakes 20 ms late. The audio clock governs: the
            // take is anchored on the boundary beat, not on wherever the wall
            // timer happened to land.
            elapse(2020);

            await vi.waitFor(() => {
                expect(mocks.startRecording).toHaveBeenCalledOnce();
            });
            expect(mocks.startRecording).toHaveBeenCalledWith(8, expect.any(Function));
            expect(updateTransportState).toHaveBeenCalledWith({ isRecording: true });
        });

        it('surfaces a missed count-in instead of silently recording a late take', () => {
            armOneBarCountIn();

            // The wake-up slips 600 ms past the boundary: too far behind the
            // beat for the take to open on it. The miss must reach the user,
            // and the armed start must not fire.
            elapse(2600);

            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('count-in'), 'warning');
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(mocks.startPlayback).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
            expect(recordingLifecycle.hasPendingRecordingStart()).toBe(false);
        });

        it('waits for the audio clock to reach the boundary when it lags the wall timer', async () => {
            armOneBarCountIn();

            // The wall timer fires on time, but the audio clock froze at 11.2 s
            // (a suspended context): the boundary has not been reached on the
            // clock that scheduled the clicks, so the take must not open
            // against it. Only the wall timers advance — the clock stays frozen.
            audioClock.currentTime = 11.2;
            await vi.advanceTimersByTimeAsync(2000);
            expect(mocks.startRecording).not.toHaveBeenCalled();

            // The context resumes; the re-armed wake finds the clock on the
            // boundary and opens the take there.
            audioClock.currentTime = 12;
            await vi.advanceTimersByTimeAsync(800);
            expect(mocks.startRecording).toHaveBeenCalledWith(8, expect.any(Function));
        });

        it('canceling the count-in cancels the armed audio-clock start', () => {
            armOneBarCountIn();

            toggleRecording();

            expect(mocks.stopActiveRecording).toHaveBeenCalledOnce();
            elapse(2600);
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('a seek mid-count-in cancels the armed start instead of misplacing the take', async () => {
            armOneBarCountIn();

            // Half a second into the two-second count-in the user seeks from
            // beat 8 to beat 32. During count-in `isRecording` is still false,
            // so the seek's recording gate alone would skip the teardown and
            // the armed wake would keep holding beat 8 — opening the take 24
            // beats behind the playhead the seek just committed.
            elapse(500);
            await executePlayheadSeek(32);

            expect(mocks.stopActiveRecording).toHaveBeenCalledOnce();
            expect(updateTransportState).toHaveBeenCalledWith({ playheadPosition: 32 });

            // Past the boundary the cancelled wake never fires: no take opens,
            // no playback starts, and no miss is surfaced for a count-in the
            // seek itself abandoned.
            elapse(2600);
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(mocks.startPlayback).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('drops a wake whose timer identity no longer matches the armed count-in', () => {
            armOneBarCountIn();

            // A cancel or a newer arm replaced the recorded identity while
            // this wake's timeout stayed pending on the timer wheel. The wake
            // no longer speaks for the armed count-in, so it must not open a
            // take: the identity guard drops it.
            recordingLifecycle.setCountInTimerId(setTimeout(() => undefined, 60_000));

            elapse(2020);

            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(mocks.startPlayback).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('starts the take immediately at the store playhead when count-in is off', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
                playheadPosition: 5,
            });

            toggleRecording();

            await vi.waitFor(() => {
                expect(mocks.startRecording).toHaveBeenCalledOnce();
            });
            expect(mocks.startRecording).toHaveBeenCalledWith(undefined, expect.any(Function));
            expect(updateTransportState).toHaveBeenCalledWith({ isRecording: true });
        });

        it('rejects count-in recording when strip bootstrap fails without arming clicks or timers, and allows retry', async () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: true,
                countInBars: 1,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 0,
            });
            mocks.ensureTrackStrips.mockReturnValueOnce({
                status: 'failed',
                reason: 'The project has an ambiguous bus owner',
            });

            toggleRecording();

            expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
            expect(mocks.scheduleClick).not.toHaveBeenCalled();
            expect(mocks.startAudioRecording).not.toHaveBeenCalled();
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(mocks.startPlayback).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalled();
            expect(recordingLifecycle.hasPendingRecordingStart()).toBe(false);
            expect(recordingLifecycle.countInTimerId).toBeNull();
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                expect.stringContaining('The project has an ambiguous bus owner'),
                'error'
            );

            elapse(2000);
            await Promise.resolve();

            expect(mocks.scheduleClick).not.toHaveBeenCalled();
            expect(mocks.startRecording).not.toHaveBeenCalled();
            expect(mocks.startAudioRecording).not.toHaveBeenCalled();
            expect(mocks.startPlayback).not.toHaveBeenCalled();
            expect(updateTransportState).not.toHaveBeenCalled();

            toggleRecording();

            expect(mocks.scheduleClick).toHaveBeenCalledTimes(4);
            elapse(2000);
            await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
            expect(mocks.startAudioRecording).toHaveBeenCalledOnce();
        });

        it('does not schedule count-in clicks after preview restoration when strip bootstrap failed', async () => {
            const restored = Promise.withResolvers<void>();
            previewIntents.beginExclusive();
            previewIntents.holdRestoration(restored.promise);
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: false,
                isRecording: false,
                countInEnabled: true,
                countInBars: 1,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 0,
            });
            mocks.ensureTrackStrips.mockReturnValueOnce({
                status: 'failed',
                reason: 'The project has an ambiguous bus owner',
            });

            toggleRecording();
            restored.resolve();
            await vi.advanceTimersByTimeAsync(0);

            expect(recordingLifecycle.hasPendingRecordingStart()).toBe(false);
            expect(mocks.scheduleClick).not.toHaveBeenCalled();
        });
    });

    describe('partial recording preservation', () => {
        afterEach(() => {
            recoveredRecordingsScanState.requestSilentScan = null;
        });

        it.each([
            ['storage-write-failed', /storage ran out of space/i],
            ['ring-overrun', /computer fell behind/i],
            ['worker-crash', /recording worker stopped unexpectedly/i],
        ] as const)(
            'commits partial audio on %s, verifies durability before retiring temp file, and names stop time and reason',
            async (reason, reasonPattern) => {
                vi.mocked(getTransportState).mockReturnValue({
                    ...defaultTransportState,
                    isPlaying: true,
                    isRecording: false,
                    countInEnabled: false,
                    punchInEnabled: false,
                    tempo: 120,
                    timeSignatureNumerator: 4,
                    timeSignatureDenominator: 4,
                });
                mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
                mocks.startRecording.mockReturnValue([
                    { id: 'clip-partial', trackId: 'track-audio', startBeat: 4, endBeat: 4 },
                ]);
                const releaseReceipt = vi.fn();
                const events: string[] = [];
                vi.mocked(ensureCachedAudioBuffersDurable).mockImplementation(async () => {
                    events.push('durable-checked');
                    return { status: 'durable', isCurrent: () => true, release: releaseReceipt };
                });
                const finalizeTempFile = vi.fn(async (outcome: 'committed' | 'preserve-for-recovery') => {
                    events.push(`finalize:${outcome}`);
                });

                publishPlaybackClock(4);
                toggleRecording();
                await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
                const recordingCallback = mocks.startAudioRecording.mock.calls[0]?.[1];
                if (!recordingCallback) {
                    throw new Error('Expected recording callback');
                }

                recordingCallback({
                    kind: 'partial',
                    buffer: { duration: 1.5 },
                    sampleZeroContextFrame: 0,
                    sampleRate: 48000,
                    frameCount: 72000,
                    reason,
                    finalizeTempFile,
                });

                await vi.waitFor(() => expect(finalizeTempFile).toHaveBeenCalledExactlyOnceWith('committed'));
                expect(events).toEqual(['durable-checked', 'finalize:committed']);
                expect(releaseReceipt).toHaveBeenCalledOnce();
                expect(mocks.commitRecording).toHaveBeenCalledOnce();
                const committedClip = mocks.commitRecording.mock.calls[0]?.[0];
                expect(committedClip).toMatchObject({ id: 'clip-partial', startBeat: 4, endBeat: 7 });
                expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringMatching(reasonPattern), 'warning');
                expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('2.4.1'), 'warning');
                expect(mocks.notifyUser).toHaveBeenCalledWith(
                    expect.stringContaining('The audio recorded up to that point was kept.'),
                    'warning'
                );
            }
        );

        it('preserves the OPFS temp file and refreshes recovery state when project durability fails', async () => {
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: true,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
                tempo: 120,
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            mocks.startRecording.mockReturnValue([
                { id: 'clip-full-disk', trackId: 'track-audio', startBeat: 0, endBeat: 0 },
            ]);
            vi.mocked(ensureCachedAudioBuffersDurable).mockResolvedValueOnce({
                status: 'failed',
                failedIds: ['rec-x'],
            });
            const requestSilentScan = vi.fn().mockResolvedValue([]);
            recoveredRecordingsScanState.requestSilentScan = requestSilentScan;
            const finalizeTempFile = vi.fn().mockResolvedValue(undefined);

            toggleRecording();
            await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
            const recordingCallback = mocks.startAudioRecording.mock.calls[0]?.[1];
            if (!recordingCallback) {
                throw new Error('Expected recording callback');
            }

            recordingCallback({
                kind: 'partial',
                buffer: { duration: 1 },
                sampleZeroContextFrame: 0,
                sampleRate: 48000,
                frameCount: 48000,
                reason: 'storage-write-failed',
                finalizeTempFile,
            });

            await vi.waitFor(() => expect(finalizeTempFile).toHaveBeenCalledExactlyOnceWith('preserve-for-recovery'));
            expect(mocks.commitRecording).toHaveBeenCalledOnce();
            expect(mocks.discardRecording).not.toHaveBeenCalled();
            expect(requestSilentScan).toHaveBeenCalledOnce();
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                expect.stringContaining('temporary recording was kept for recovery'),
                'error'
            );
        });

        it('places partial audio with unknown clock position as a muted recovery clip and finalizes temp file', async () => {
            vi.mocked(getTransportState).mockReturnValue({
                ...defaultTransportState,
                isPlaying: true,
                isRecording: false,
                countInEnabled: false,
                punchInEnabled: false,
                tempo: 120,
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: armedAudioTrack() });
            mocks.startRecording.mockReturnValue([
                { id: 'clip-muted-partial', trackId: 'track-audio', startBeat: 8, endBeat: 8 },
            ]);
            vi.mocked(prepareRecoveredRecording).mockImplementationOnce((clip, endBeat) => ({
                ...clip,
                name: 'Recovered recording — align before playback',
                startBeat: 0,
                endBeat,
                muted: true,
            }));
            vi.mocked(ensureCachedAudioBuffersDurable).mockResolvedValueOnce({
                status: 'durable',
                isCurrent: () => true,
                release: vi.fn(),
            });
            const finalizeTempFile = vi.fn().mockResolvedValue(undefined);

            toggleRecording();
            await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());
            const recordingCallback = mocks.startAudioRecording.mock.calls[0]?.[1];
            if (!recordingCallback) {
                throw new Error('Expected recording callback');
            }

            recordingCallback({
                kind: 'partial',
                buffer: { duration: 2 },
                sampleZeroContextFrame: null,
                sampleRate: 48000,
                frameCount: 96000,
                reason: 'worker-crash',
                finalizeTempFile,
            });

            await vi.waitFor(() => expect(finalizeTempFile).toHaveBeenCalledExactlyOnceWith('committed'));
            expect(mocks.commitRecording).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'clip-muted-partial', muted: true, startBeat: 0, endBeat: 4 }),
                undefined,
                expect.any(Object)
            );
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                expect.stringContaining('placed as a muted recording'),
                'warning'
            );
        });
    });

    it('compensates manual recording by mix latency captured at take start rather than per-track delay', async () => {
        const recordingClip = {
            id: 'clip-recording',
            trackId: 'track-audio',
            startBeat: 4,
            endBeat: 4,
        };
        audioClock.currentTime = 10;
        audioClock.baseLatency = 0.01;
        // Per-track playback delay is 0 on a latent armed track; session mix latency is 0.04 s.
        // Total latency = 0.01 + 0.04 = 0.05 s = 0.10 beats at 120 BPM -> starts at 3.90.
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getMixLatencySeconds.mockReturnValue(0.04);
        vi.mocked(getTransportState).mockReturnValue({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: false,
            countInEnabled: false,
            punchInEnabled: false,
            tempo: 120,
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'track-audio', kind: 'audio', armed: true }],
        });
        mocks.startRecording.mockReturnValue([recordingClip]);
        publishPlaybackClock(recordingClip.startBeat);

        toggleRecording();
        await vi.waitFor(() => expect(mocks.startRecording).toHaveBeenCalledOnce());

        // Mid-take change to mix latency must not alter the take's captured latency.
        mocks.getMixLatencySeconds.mockReturnValue(0.5);

        const captured = mocks.startAudioRecording.mock.calls[0]?.[1];
        if (!captured) {
            throw new Error('Expected recording callback to be registered');
        }
        captured({
            kind: 'completed',
            sampleZeroContextFrame: sampleZeroFrame,
            sampleRate: 48000,
            buffer: { duration: 2 },
        });
        await Promise.resolve();

        const clipUpdate = mocks.commitRecording.mock.calls[0]?.[0];
        expect(clipUpdate?.startBeat).toBeCloseTo(3.9, 9);
    });
});
