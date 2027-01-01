import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    captureGestureClock,
    defaultTransportState,
    timeSignatureMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { loopStationTakePublications } from '../../../stores/loopStationTakePublications';
import { beginLoopStationFirstPass } from '../beginLoopStationFirstPass';
import { loopSlotAudio } from '../loopSlotAudio';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { stopSlot } from '../stopSlot';
import { triggerSlot } from '../triggerSlot';

const {
    cacheAudioBuffer,
    ensureCachedAudioBuffersDurable,
    getAudioContext,
    notifyUser,
    projectPosition,
    scanRecoverableRecordings,
} = vi.hoisted(() => ({
    cacheAudioBuffer: vi.fn(),
    ensureCachedAudioBuffersDurable: vi.fn(async () => ({
        status: 'durable' as const,
        isCurrent: () => true,
        release: vi.fn(),
    })),
    getAudioContext: vi.fn(),
    notifyUser: vi.fn(),
    projectPosition: vi.fn(),
    scanRecoverableRecordings: vi.fn().mockResolvedValue([]),
}));
const command = vi.hoisted(() => ({ executeAppAction: vi.fn() }));

vi.mock('#/modules/Command/useCases', () => ({
    executeAppAction: command.executeAppAction,
    executeUserAppAction: command.executeAppAction,
    pushUndoEntry: vi.fn(),
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => [{ id: 'track', kind: 'audio', armed: true, inputId: 'mic' }],
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    cacheAudioBuffer,
    createNativeRecordingCaptureClock: () => ({ read: () => ({ carrier: 'browser' }) }),
    ensureCachedAudioBuffersDurable,
    getAudioContext,
    getCompensationDelay: () => 0,
    openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
    startLoopStationCapture: vi.fn(),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRootIdentity: () => 'project',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: () => undefined,
}));
vi.mock('#/modules/Transport/stores', async () => {
    const { createStore } = await import('#/infra/store/createStore');
    return {
        captureGestureClock: vi.fn(),
        DEFAULT_TEMPO_BPM: 120,
        defaultTransportState: {},
        playheadClockRef: { generation: 0 },
        playheadWrapCountRef: { current: 0 },
        readNextPhysicalBarBoundary: ({ beat, includeCurrent }: { beat: number; includeCurrent: boolean }) =>
            [0, 3, 5, 7.5, 10].find((line) => line > beat || (includeCurrent && line === beat)) ?? null,
        tempoMapStore: createStore({ initialData: { changes: [] } }),
        timeSignatureMapStore: createStore({ initialData: { changes: [] } }),
        transportStore: createStore(),
    };
});
vi.mock('#/modules/Transport/useCases', async () => {
    const { mockGetConstantMeterInRange } = await import('../../../__tests__/constantMeterInRangeMock');
    return {
        beatAtSecondsFromAnchor: vi.fn((_changes: unknown, anchor: number, seconds: number) => anchor + 2 * seconds),
        createMusicalPositionProjector: () => projectPosition,
        getConstantMeterInRange: mockGetConstantMeterInRange,
        scanRecoverableRecordings,
        secondsBetweenBeats: (_changes: unknown, from: number, to: number, tempo: number) => ((to - from) * 60) / tempo,
    };
});
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser }));
vi.mock('../triggerSlot', () => ({ triggerSlot: vi.fn() }));

const slot: LoopSlot = {
    id: 'slot',
    trackId: 'track',
    row: 0,
    column: 0,
    state: 'empty',
    lengthBeats: 0,
    layers: [],
    loopCount: 0,
    volume: 1,
    quantize: true,
    fadeBeats: 0.125,
};
const sampleRate = 1_000;
const parked = {
    playheadPosition: 6.4,
    isPlaying: false,
    tempo: 60,
    timeSignatureNumerator: 3,
    timeSignatureDenominator: 4,
    isLooping: false,
    loopStart: 1,
    loopEnd: 7,
} satisfies Partial<NonNullable<typeof transportStore.value>>;

function createBuffer(numberOfChannels: number, length: number, rate: number): AudioBuffer {
    const data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return {
        length,
        sampleRate: rate,
        numberOfChannels,
        duration: length / rate,
        getChannelData: (channel: number) => {
            const pcm = data.at(channel);
            if (!pcm) {
                throw new Error('Missing fixture PCM channel.');
            }
            return pcm;
        },
    } as AudioBuffer;
}

function openCapture() {
    const firstFrame = Promise.withResolvers<{ sampleZeroContextFrame: number; sampleRate: number }>();
    const terminal = Promise.withResolvers<
        | {
              kind: 'completed';
              sampleZeroContextFrame: number;
              sampleRate: number;
              inputLatencySeconds: null;
              buffer: AudioBuffer;
          }
        | {
              kind: 'partial';
              sampleZeroContextFrame: number | null;
              sampleRate: number;
              frameCount: number;
              reason: 'storage-write-failed' | 'ring-overrun' | 'worker-crash' | 'worker-error' | 'flush-timeout';
              detail: string;
              inputLatencySeconds: null;
              correctedQuanta: number;
              buffer: AudioBuffer;
              finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
          }
    >();
    const handle = { firstFrame: firstFrame.promise, terminal: terminal.promise, stop: vi.fn(), dispose: vi.fn() };
    const startCapture = vi.fn(() => handle);
    injectDependencies(beginLoopStationFirstPass, { startCapture });
    return {
        startCapture,
        terminal: terminal.promise,
        stop: handle.stop,
        dispose: handle.dispose,
        publishStart: (sampleZeroContextFrame: number) => firstFrame.resolve({ sampleZeroContextFrame, sampleRate }),
        complete: (sampleZeroContextFrame: number, frames: number) =>
            terminal.resolve({
                kind: 'completed',
                sampleZeroContextFrame,
                sampleRate,
                inputLatencySeconds: null,
                buffer: createBuffer(2, frames, sampleRate),
            }),
        partial: (
            sampleZeroContextFrame: number | null,
            frames: number,
            reason: 'storage-write-failed' | 'ring-overrun' | 'worker-crash' = 'storage-write-failed',
            finalizeTempFile = vi.fn().mockResolvedValue(undefined)
        ) => {
            terminal.resolve({
                kind: 'partial',
                sampleZeroContextFrame,
                sampleRate,
                frameCount: frames,
                reason,
                detail: 'stopped early',
                inputLatencySeconds: null,
                correctedQuanta: 0,
                buffer: createBuffer(2, frames, sampleRate),
                finalizeTempFile,
            });
            return finalizeTempFile;
        },
    };
}

function readSlot() {
    return loopStationStore.value?.slots.at(0);
}

describe('fixed Loop Station first-pass capture', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        command.executeAppAction.mockImplementation(
            async (
                action: Extract<AppAction, { type: 'editLoopStationSlot' }>,
                options?: { shouldCommit?: () => boolean }
            ) => {
                if (options?.shouldCommit?.() === false) {
                    return;
                }
                if (action.payload.kind === 'completeTake') {
                    loopStationTakePublications.get(action.payload.token)?.install();
                }
            }
        );
        transportStore.set({ ...defaultTransportState, ...parked });
        timeSignatureMapStore.set({ changes: [] });
        vi.mocked(beatAtSecondsFromAnchor).mockImplementation(
            (_changes: unknown, anchor: number, seconds: number) => anchor + 2 * seconds
        );
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 6.4,
            audioTimeSeconds: null,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        projectPosition.mockReturnValue({ timeSigNum: 5, timeSigDen: 8, bpm: 120 });
        getAudioContext.mockReturnValue({ sampleRate, currentTime: 20, createBuffer });
        loopStationStore.set({
            slots: [slot],
            sceneCount: 8,
            activeScene: 0,
            armed: true,
            syncToTransport: true,
            fixedLoopLengthBars: 2,
        });
    });

    afterEach(resetLoopStationForProject);

    it('waits for the actual first PCM frame, keeps the selected length and plays the completed stopped pass', async () => {
        const input = openCapture();
        beginLoopStationFirstPass(slot);
        expect(input.startCapture).toHaveBeenCalledExactlyOnceWith({
            slotId: 'slot',
            trackId: 'track',
            inputId: 'mic',
            recoveryMetadata: expect.objectContaining({
                projectId: null,
                trackName: null,
                startBeat: expect.any(Number),
                latencySeconds: expect.any(Number),
            }),
        });
        expect(readSlot()?.state).toBe('waiting');
        const owner = loopSlotAudio.get(slot.id);
        if (owner?.kind !== 'capture') {
            throw new Error('The first pass has no capture owner.');
        }
        owner.finish();
        expect(input.stop).not.toHaveBeenCalled();
        expect(triggerSlot).not.toHaveBeenCalled();

        loopStationStore.update((state) => (state ? { ...state, fixedLoopLengthBars: 1 } : state));
        input.publishStart(20_128);
        await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(22_628));
        expect(projectPosition).toHaveBeenCalledExactlyOnceWith(6.4);
        expect(readSlot()?.state).toBe('queuedFinish');
        expect(triggerSlot).not.toHaveBeenCalled();

        input.complete(20_128, 2_500);
        await vi.waitFor(() => expect(triggerSlot).toHaveBeenCalledExactlyOnceWith(slot.id));
        expect(readSlot()).toMatchObject({ lengthBeats: 5, recordedBeatsPerBar: 2.5, layers: [{ layerIndex: 0 }] });
        expect(transportStore.value?.isPlaying).toBe(false);
    });

    it('rejects a short terminal PCM interval before installing a layer or starting playback', async () => {
        const input = openCapture();
        beginLoopStationFirstPass(slot);
        input.publishStart(20_128);
        await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(22_628));
        input.complete(20_128, 2_499);
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledOnce());
        expect(readSlot()).toMatchObject({ state: 'empty', layers: [] });
        expect(cacheAudioBuffer).not.toHaveBeenCalled();
        expect(triggerSlot).not.toHaveBeenCalled();
    });

    it('measures physical bar lines through two off-grid cycle wraps and fences Stop', async () => {
        const input = openCapture();
        transportStore.update((state) => (state ? { ...state, isPlaying: true, isLooping: true } : state));
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 1,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) => (state ? { ...state, fixedLoopLengthBars: 4 } : state));
        beginLoopStationFirstPass(slot);
        expect(input.startCapture).toHaveBeenCalledExactlyOnceWith({
            slotId: 'slot',
            trackId: 'track',
            inputId: 'mic',
            startFrame: 22_000,
            recoveryMetadata: expect.objectContaining({
                projectId: null,
                trackName: null,
                startBeat: expect.any(Number),
                latencySeconds: expect.any(Number),
            }),
        });
        input.publishStart(22_000);
        await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(34_000));

        stopSlot(slot.id);
        expect(input.dispose).toHaveBeenCalledOnce();
        expect(readSlot()).toMatchObject({ state: 'empty', layers: [] });
        input.complete(22_000, 12_000);
        await input.terminal;
        expect(cacheAudioBuffer).not.toHaveBeenCalled();
        expect(triggerSlot).not.toHaveBeenCalled();
    });

    it('stops one selected bar at a bar-aligned loop seam when the loop start is off-grid', async () => {
        const input = openCapture();
        transportStore.update((state) =>
            state ? { ...state, isPlaying: true, isLooping: true, loopStart: 1, loopEnd: 7.5 } : state
        );
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 3.5,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) => (state ? { ...state, fixedLoopLengthBars: 1 } : state));
        beginLoopStationFirstPass(slot);
        expect(input.startCapture).toHaveBeenCalledExactlyOnceWith({
            slotId: 'slot',
            trackId: 'track',
            inputId: 'mic',
            startFrame: 21_500,
            recoveryMetadata: expect.objectContaining({
                projectId: null,
                trackName: null,
                startBeat: expect.any(Number),
                latencySeconds: expect.any(Number),
            }),
        });
        input.publishStart(21_500);
        await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(24_000));
        input.complete(21_500, 2_500);
        await vi.waitFor(() => expect(triggerSlot).toHaveBeenCalledOnce());
        expect(readSlot()).toMatchObject({ lengthBeats: 2.5, recordedBeatsPerBar: 3, state: 'ready' });
    });

    it('starts a fixed pass at the next sounding bar when the off-grid loop end is a bar line', async () => {
        const input = openCapture();
        transportStore.update((state) => {
            if (!state) {
                return state;
            }
            return { ...state, isPlaying: true, isLooping: true, playheadPosition: 4, loopStart: 1, loopEnd: 5 };
        });
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 4,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) => (state ? { ...state, fixedLoopLengthBars: 1 } : state));
        beginLoopStationFirstPass(slot);
        expect(input.startCapture).toHaveBeenCalledExactlyOnceWith({
            slotId: 'slot',
            trackId: 'track',
            inputId: 'mic',
            startFrame: 23_000,
            recoveryMetadata: expect.objectContaining({
                projectId: null,
                trackName: null,
                startBeat: 4,
                latencySeconds: expect.any(Number),
            }),
        });
        input.publishStart(23_000);
        await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(25_000));
        input.complete(23_000, 2_000);
        await vi.waitFor(() => expect(triggerSlot).toHaveBeenCalledOnce());
        expect(readSlot()).toMatchObject({ lengthBeats: 2, recordedBeatsPerBar: 3, state: 'ready' });
    });

    it.each([
        { timeSigNum: 3, timeSigDen: 4, expectedBeatsPerBar: 3, expectedLengthBeats: 6, expectedFrames: 3_000 },
        { timeSigNum: 6, timeSigDen: 8, expectedBeatsPerBar: 3, expectedLengthBeats: 6, expectedFrames: 3_000 },
    ])(
        'stores quarter-note recordedBeatsPerBar=$expectedBeatsPerBar for a free fixed pass in $timeSigNum/$timeSigDen',
        async ({ timeSigNum, timeSigDen, expectedBeatsPerBar, expectedLengthBeats, expectedFrames }) => {
            const input = openCapture();
            projectPosition.mockReturnValue({ timeSigNum, timeSigDen, bpm: 120 });

            beginLoopStationFirstPass(slot);
            input.publishStart(20_128);
            await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(20_128 + expectedFrames));
            input.complete(20_128, expectedFrames);

            await vi.waitFor(() => expect(triggerSlot).toHaveBeenCalledOnce());
            expect(readSlot()).toMatchObject({
                lengthBeats: expectedLengthBeats,
                recordedBeatsPerBar: expectedBeatsPerBar,
            });
        }
    );

    it('stores recordedBeatsPerBar=3 for a quantized fixed pass in 3/4', async () => {
        const input = openCapture();
        transportStore.update((state) => (state ? { ...state, isPlaying: true, tempo: 60 } : state));
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: -0.5,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) => (state ? { ...state, fixedLoopLengthBars: 1 } : state));

        beginLoopStationFirstPass(slot);
        expect(input.startCapture).toHaveBeenCalledWith(expect.objectContaining({ startFrame: 20_500 }));
        input.publishStart(20_500);
        await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(23_500));
        input.complete(20_500, 3_000);

        await vi.waitFor(() => expect(triggerSlot).toHaveBeenCalledOnce());
        expect(readSlot()).toMatchObject({ lengthBeats: 3, recordedBeatsPerBar: 3, state: 'ready' });
    });

    it('stores recordedBeatsPerBar=null for a quantized fixed pass crossing a meter change', async () => {
        const input = openCapture();
        transportStore.update((state) => (state ? { ...state, isPlaying: true, tempo: 60 } : state));
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-5-8', beat: 5, numerator: 5, denominator: 8 }],
        });
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 0.5,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) => (state ? { ...state, fixedLoopLengthBars: 2 } : state));

        beginLoopStationFirstPass(slot);
        expect(input.startCapture).toHaveBeenCalledWith(expect.objectContaining({ startFrame: 22_500 }));
        input.publishStart(22_500);
        await vi.waitFor(() => expect(input.stop).toHaveBeenCalledExactlyOnceWith(27_000));
        input.complete(22_500, 4_500);

        await vi.waitFor(() => expect(triggerSlot).toHaveBeenCalledOnce());
        expect(readSlot()).toMatchObject({ lengthBeats: 4.5, recordedBeatsPerBar: null, state: 'ready' });
    });

    it('stores recordedBeatsPerBar=3 for a quantized manual pass in 3/4 and null when crossing a meter change', async () => {
        const constantInput = openCapture();
        transportStore.update((state) => (state ? { ...state, isPlaying: true, tempo: 60 } : state));
        loopStationStore.update((state) => (state ? { ...state, fixedLoopLengthBars: 0 } : state));
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: -0.5,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });

        beginLoopStationFirstPass(slot);
        constantInput.publishStart(20_500);
        await vi.waitFor(() => expect(readSlot()?.state).toBe('recording'));
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 1,
            audioTimeSeconds: 21.5,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        const constantOwner = loopSlotAudio.get(slot.id);
        if (constantOwner?.kind !== 'capture') {
            throw new Error('Missing capture owner');
        }
        constantOwner.finish();
        expect(constantInput.stop).toHaveBeenCalledExactlyOnceWith(23_500);
        constantInput.complete(20_500, 3_000);
        await vi.waitFor(() =>
            expect(readSlot()).toMatchObject({ lengthBeats: 3, recordedBeatsPerBar: 3, state: 'ready' })
        );

        resetLoopStationForProject();
        loopStationStore.set({
            slots: [slot],
            sceneCount: 8,
            activeScene: 0,
            armed: true,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        });
        const mixedInput = openCapture();
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-5-8', beat: 4, numerator: 5, denominator: 8 }],
        });
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 0.5,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });

        beginLoopStationFirstPass(slot);
        mixedInput.publishStart(22_500);
        await vi.waitFor(() => expect(readSlot()?.state).toBe('recording'));
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 3.5,
            audioTimeSeconds: 23,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        const mixedOwner = loopSlotAudio.get(slot.id);
        if (mixedOwner?.kind !== 'capture') {
            throw new Error('Missing capture owner');
        }
        mixedOwner.finish();
        expect(mixedInput.stop).toHaveBeenCalledExactlyOnceWith(24_500);
        mixedInput.complete(22_500, 2_000);
        await vi.waitFor(() =>
            expect(readSlot()).toMatchObject({ lengthBeats: 2, recordedBeatsPerBar: null, state: 'ready' })
        );
    });

    it('snapshots the meter map at Record start for free manual passes (constant 3/4, mixed -> null)', async () => {
        transportStore.update((state) =>
            state ? { ...state, isPlaying: false, playheadPosition: 0, tempo: 120 } : state
        );
        loopStationStore.update((state) =>
            state ? { ...state, syncToTransport: false, fixedLoopLengthBars: 0 } : state
        );

        // Constant 3/4 even if the meter map mutates before Finish.
        const snapshotInput = openCapture();
        beginLoopStationFirstPass(slot);
        snapshotInput.publishStart(20_000);
        await vi.waitFor(() => expect(readSlot()?.state).toBe('recording'));
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-late', beat: 1, numerator: 4, denominator: 4 }],
        });
        const snapshotOwner = loopSlotAudio.get(slot.id);
        if (snapshotOwner?.kind !== 'capture') {
            throw new Error('Missing capture owner');
        }
        snapshotOwner.finish();
        snapshotInput.complete(20_000, 1_500);
        await vi.waitFor(() =>
            expect(readSlot()).toMatchObject({ lengthBeats: 3, recordedBeatsPerBar: 3, state: 'stopped' })
        );

        // Mixed meter in force at Record start yields null.
        resetLoopStationForProject();
        loopStationStore.set({
            slots: [slot],
            sceneCount: 8,
            activeScene: 0,
            armed: true,
            syncToTransport: false,
            fixedLoopLengthBars: 0,
        });
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-mid', beat: 1.5, numerator: 4, denominator: 4 }],
        });
        const mixedInput = openCapture();
        beginLoopStationFirstPass(slot);
        mixedInput.publishStart(20_000);
        await vi.waitFor(() => expect(readSlot()?.state).toBe('recording'));
        const mixedOwner = loopSlotAudio.get(slot.id);
        if (mixedOwner?.kind !== 'capture') {
            throw new Error('Missing capture owner');
        }
        mixedOwner.finish();
        mixedInput.complete(20_000, 1_500);
        await vi.waitFor(() =>
            expect(readSlot()).toMatchObject({ lengthBeats: 3, recordedBeatsPerBar: null, state: 'stopped' })
        );
    });

    it('uses live captureGestureClock beat for a free manual pass started while playing', async () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            playheadPosition: 0,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            isLooping: false,
        });
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-3-4', beat: 16, numerator: 3, denominator: 4 }],
        });
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 16,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) =>
            state ? { ...state, syncToTransport: false, fixedLoopLengthBars: 0 } : state
        );

        const input = openCapture();
        beginLoopStationFirstPass(slot);
        input.publishStart(20_000);
        await vi.waitFor(() => expect(readSlot()?.state).toBe('recording'));
        const owner = loopSlotAudio.get(slot.id);
        if (owner?.kind !== 'capture') {
            throw new Error('Missing capture owner');
        }
        owner.finish();
        input.complete(20_000, 1_500);

        await vi.waitFor(() =>
            expect(readSlot()).toMatchObject({ lengthBeats: 3, recordedBeatsPerBar: 3, state: 'stopped' })
        );
    });

    it('folds a playing free manual pass across loop wraps without crossing unreached changes at loopEnd', async () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            playheadPosition: 0,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            isLooping: true,
            loopStart: 4,
            loopEnd: 8,
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'ts-3-4', beat: 4, numerator: 3, denominator: 4 },
                { id: 'ts-5-8', beat: 8, numerator: 5, denominator: 8 },
            ],
        });
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 6,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) =>
            state ? { ...state, syncToTransport: false, fixedLoopLengthBars: 0 } : state
        );

        const input = openCapture();
        beginLoopStationFirstPass(slot);
        input.publishStart(20_000);
        await vi.waitFor(() => expect(readSlot()?.state).toBe('recording'));
        const owner = loopSlotAudio.get(slot.id);
        if (owner?.kind !== 'capture') {
            throw new Error('Missing capture owner');
        }
        owner.finish();
        input.complete(20_000, 2_000);

        await vi.waitFor(() =>
            expect(readSlot()).toMatchObject({ lengthBeats: 4, recordedBeatsPerBar: 3, state: 'stopped' })
        );
    });

    it('marks a playing free manual pass mixed (null) when wrapping through a different meter inside [loopStart, anchorBeat)', async () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            playheadPosition: 0,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            isLooping: true,
            loopStart: 4,
            loopEnd: 8,
        });
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-3-4', beat: 6, numerator: 3, denominator: 4 }],
        });
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 6,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
        loopStationStore.update((state) =>
            state ? { ...state, syncToTransport: false, fixedLoopLengthBars: 0 } : state
        );

        const input = openCapture();
        beginLoopStationFirstPass(slot);
        input.publishStart(20_000);
        await vi.waitFor(() => expect(readSlot()?.state).toBe('recording'));
        const owner = loopSlotAudio.get(slot.id);
        if (owner?.kind !== 'capture') {
            throw new Error('Missing capture owner');
        }
        owner.finish();
        input.complete(20_000, 2_000);

        await vi.waitFor(() =>
            expect(readSlot()).toMatchObject({ lengthBeats: 4, recordedBeatsPerBar: null, state: 'stopped' })
        );
    });

    it('installs a partial first pass ending at the last good frame and commits temp file removal', async () => {
        const input = openCapture();
        vi.mocked(beatAtSecondsFromAnchor).mockImplementation((_c, anchor, seconds) => anchor + seconds * 2);
        beginLoopStationFirstPass(slot);
        input.publishStart(20_000);
        const finalizeTempFile = input.partial(20_000, 1_500, 'ring-overrun');

        await vi.waitFor(() => expect(finalizeTempFile).toHaveBeenCalledExactlyOnceWith('committed'));
        expect(readSlot()).toMatchObject({ lengthBeats: 3, state: 'stopped', layers: [{ layerIndex: 0 }] });
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('computer fell behind'), 'warning');
    });

    it('preserves Loop Station temp file for recovery when partial first-pass commit fails', async () => {
        const input = openCapture();
        command.executeAppAction.mockRejectedValueOnce(new Error('storage full'));
        beginLoopStationFirstPass(slot);
        input.publishStart(20_000);
        const finalizeTempFile = input.partial(20_000, 1_500, 'storage-write-failed');

        await vi.waitFor(() => expect(finalizeTempFile).toHaveBeenCalledExactlyOnceWith('preserve-for-recovery'));
        expect(readSlot()).toMatchObject({ state: 'empty', layers: [] });
        expect(scanRecoverableRecordings).toHaveBeenCalledWith(null, { silent: true });
        expect(notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('temporary recording was kept for recovery'),
            'error'
        );
    });

    it('preserves Loop Station temp file for recovery when partial first-pass durability fails', async () => {
        const input = openCapture();
        vi.mocked(beatAtSecondsFromAnchor).mockImplementation((_c, anchor, seconds) => anchor + seconds * 2);
        ensureCachedAudioBuffersDurable.mockResolvedValueOnce({
            status: 'failed',
            failedIds: ['layer-1'],
        } as unknown as Awaited<ReturnType<typeof ensureCachedAudioBuffersDurable>>);
        beginLoopStationFirstPass(slot);
        input.publishStart(20_000);
        const finalizeTempFile = input.partial(20_000, 1_500, 'storage-write-failed');

        await vi.waitFor(() => expect(finalizeTempFile).toHaveBeenCalledExactlyOnceWith('preserve-for-recovery'));
        expect(scanRecoverableRecordings).toHaveBeenCalledWith(null, { silent: true });
        expect(notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('temporary recording was kept for recovery'),
            'error'
        );
    });
});
