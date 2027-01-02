import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

import { handleEditLoopStationSlot } from '../../../handlers/sessionLauncher/handleEditLoopStationSlot';
import { committedLoopStationStore } from '../../../stores/committedLoopStationStore';
import { loopStationProjectRevisionStore } from '../../../stores/loopStationProjectRevisionStore';
import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { beginLoopStationFirstPass } from '../beginLoopStationFirstPass';
import { beginLoopStationOverdub } from '../beginLoopStationOverdub';
import { changeLoopHistory } from '../changeLoopHistory';
import { clearSlot } from '../clearSlot';
import { loopSlotAudio } from '../loopSlotAudio';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { setSlotOverdubFeedback } from '../setSlotOverdubFeedback';
import { stopAllSlots } from '../stopAllSlots';
import { stopSlot } from '../stopSlot';
import { toggleRecord } from '../toggleRecord';
import { triggerPad } from '../triggerPad';
import { triggerSlot } from '../triggerSlot';
import { undoLastLayer } from '../undoLastLayer';

const audio = vi.hoisted(() => ({
    buffers: new Map<string, AudioBuffer>(),
    cacheAudioBuffer: vi.fn(),
    ensureCachedAudioBuffersDurable: vi.fn(async () => ({
        status: 'durable' as const,
        isCurrent: () => true,
        release: vi.fn(),
    })),
    getAudioContext: vi.fn(),
    getCompensationDelay: vi.fn(() => 0.003),
    getMixLatencySeconds: vi.fn(() => 0.003),
    holdAudioBufferForSession: vi.fn(),
    getTrackStrip: vi.fn(() => ({})),
    readNativeClock: vi.fn(),
    openCachedAudioBufferHold: vi.fn(),
    playLoopStationBuffer: vi.fn(),
}));
const scanRecoverableRecordings = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const notifyUser = vi.hoisted(() => vi.fn());
vi.mock('#/modules/AudioEngine/useCases', () => ({
    cacheAudioBuffer: audio.cacheAudioBuffer,
    createNativeRecordingCaptureClock: () => ({ read: audio.readNativeClock }),
    ensureCachedAudioBuffersDurable: audio.ensureCachedAudioBuffersDurable,
    getAudioContext: audio.getAudioContext,
    getCachedAudioBuffer: ({ bufferId }: { bufferId: string }) => audio.buffers.get(bufferId) ?? null,
    getCompensationDelay: audio.getCompensationDelay,
    getMixLatencySeconds: audio.getMixLatencySeconds,
    holdAudioBufferForSession: audio.holdAudioBufferForSession,
    getTrackStrip: audio.getTrackStrip,
    openCachedAudioBufferHold: audio.openCachedAudioBufferHold,
    playLoopStationBuffer: audio.playLoopStationBuffer,
    startLoopStationCapture: vi.fn(),
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => [{ id: 'track-a', kind: 'audio', armed: true, inputId: 'chosen-input' }],
    projectTrackToLiveStrip: vi.fn(),
}));
const command = vi.hoisted(() => ({ execute: vi.fn(), readRoot: vi.fn(), root: 'project-root' }));
vi.mock('#/modules/Command/useCases', () => ({
    executeAppAction: command.execute,
    executeUserAppAction: command.execute,
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    DOC_PREFIX_ROOT: 'root',
    captureProjectRootIdentity: () => command.root,
    getCrdtDoc: command.readRoot,
}));
const gesture = vi.hoisted(() => ({
    read: vi.fn(),
}));
vi.mock('#/modules/Transport/stores', async () => {
    const { createStore } = await import('#/infra/store/createStore');
    const defaultTransportState = {
        playheadPosition: 0,
        isPlaying: false,
        tempo: 120,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
        isLooping: false,
        loopStart: 0,
        loopEnd: 4,
    };
    const transportStore = createStore({ initialData: defaultTransportState });
    return {
        defaultTransportState,
        DEFAULT_TEMPO_BPM: 120,
        captureGestureClock: gesture.read,
        playheadClockRef: { generation: 0 },
        playheadWrapCountRef: { current: 0 },
        readNextPhysicalBarBoundary: ({ beat, includeCurrent }: { beat: number; includeCurrent: boolean }) => {
            const bar = transportStore.value?.timeSignatureNumerator ?? 4;
            return (includeCurrent ? Math.ceil(beat / bar) : Math.floor(beat / bar) + 1) * bar;
        },
        transportStore,
        tempoMapStore: createStore({ initialData: { changes: [] } }),
        timeSignatureMapStore: createStore({ initialData: { changes: [] } }),
    };
});
vi.mock('#/modules/Transport/useCases', async () => {
    const { mockGetConstantMeterInRange } = await import('../../../__tests__/constantMeterInRangeMock');
    return {
        createMusicalPositionProjector: vi.fn(),
        beatAtSecondsFromAnchor: (_changes: unknown, anchor: number, seconds: number) => anchor + 2 * seconds,
        getConstantMeterInRange: mockGetConstantMeterInRange,
        scanRecoverableRecordings,
        secondsBetweenBeats: (_changes: unknown, from: number, to: number, tempo: number) => ((to - from) * 60) / tempo,
    };
});
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser }));

function createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
        length,
        sampleRate,
        duration: length / sampleRate,
        numberOfChannels: channels,
        getChannelData: (channel: number) => data[channel]!,
    } as AudioBuffer;
}

type CaptureFirstFrame = {
    sampleZeroContextFrame: number;
    sampleRate: number;
    inputLatencySeconds?: number | null;
};

const SAMPLE_RATE = 1_000;
let contextTime = 23;
const FIRST_FRAME: CaptureFirstFrame = {
    sampleZeroContextFrame: 23_040,
    sampleRate: SAMPLE_RATE,
    inputLatencySeconds: 0.002,
};

type Result =
    | (CaptureFirstFrame & {
          kind: 'completed';
          buffer: AudioBuffer;
          inputLatencySeconds: number;
          correctedQuanta: number;
      })
    | {
          kind: 'partial';
          sampleZeroContextFrame: number | null;
          sampleRate: number;
          frameCount: number;
          reason: 'storage-write-failed' | 'ring-overrun' | 'worker-crash' | 'worker-error' | 'flush-timeout';
          detail: string;
          buffer: AudioBuffer;
          inputLatencySeconds: number | null;
          correctedQuanta: number;
          finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
      }
    | { kind: 'failed'; reason: string };

function capture() {
    const firstFrame = Promise.withResolvers<CaptureFirstFrame>();
    const terminal = Promise.withResolvers<Result>();
    const handle = { firstFrame: firstFrame.promise, terminal: terminal.promise, stop: vi.fn(), dispose: vi.fn() };
    const complete = (buffer = createBuffer(2, 40, SAMPLE_RATE), frame: CaptureFirstFrame = FIRST_FRAME) => {
        terminal.resolve({ ...frame, kind: 'completed', buffer, inputLatencySeconds: 0.002, correctedQuanta: 0 });
    };
    const partial = (
        buffer = createBuffer(2, 40, SAMPLE_RATE),
        frame: CaptureFirstFrame | null = FIRST_FRAME,
        reason: 'storage-write-failed' | 'ring-overrun' | 'worker-crash' = 'storage-write-failed',
        finalizeTempFile = vi.fn().mockResolvedValue(undefined)
    ) => {
        terminal.resolve({
            kind: 'partial',
            sampleZeroContextFrame: frame?.sampleZeroContextFrame ?? null,
            sampleRate: frame?.sampleRate ?? SAMPLE_RATE,
            frameCount: buffer.length,
            reason,
            detail: 'stopped early',
            buffer,
            inputLatencySeconds: 0.002,
            correctedQuanta: 0,
            finalizeTempFile,
        });
        return finalizeTempFile;
    };
    return { firstFrame, terminal, handle, complete, partial };
}

function slot(id: string, overrides: Partial<LoopSlot> = {}): LoopSlot {
    return {
        id,
        trackId: 'track-a',
        row: 0,
        column: 0,
        state: 'empty',
        lengthBeats: 0,
        layers: [],
        loopCount: 0,
        volume: 1,
        quantize: true,
        ...overrides,
    };
}

function readSlot(slotId: string): LoopSlot | undefined {
    return loopStationStore.value?.slots.find(({ id }) => id === slotId);
}

const playback = () => ({
    startFrame: 24_000,
    sampleRate: SAMPLE_RATE,
    ready: Promise.resolve(),
    isSounding: vi.fn(() => true),
    prepareBufferReplacement: vi.fn(() => ({ commit: vi.fn(), cancel: vi.fn() })),
    replaceBuffer: vi.fn(),
    openOverdubPreview: vi.fn(() => ({
        prepare: vi.fn().mockResolvedValue(undefined),
        finish: vi.fn<() => number | undefined>(),
        dispose: vi.fn(),
    })),
    stop: vi.fn(),
});

function playBase() {
    const base = createBuffer(2, 40, SAMPLE_RATE);
    base.getChannelData(0)[12] = 0.4;
    base.getChannelData(1)[12] = -0.2;
    audio.buffers.set('base', base);
    loopStationStore.set({
        ...loopStationStore.value!,
        slots: [
            slot('slot-a', {
                state: 'stopped',
                audioBufferId: 'base',
                lengthBeats: 0.08,
                layers: [{ id: 'base', layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z' }],
            }),
        ],
        syncToTransport: true,
        recordQuantization: 'bar',
    });
    committedLoopStationStore.set({
        slots: [
            {
                id: 'slot-a',
                trackId: 'track-a',
                row: 0,
                column: 0,
                audioBufferId: 'base',
                lengthBeats: 0.08,
                layers: [{ id: 'base', layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z' }],
                volume: 1,
                quantize: true,
            },
        ],
    });
    transportStore.set({ ...defaultTransportState, isPlaying: true });
    const live = playback();
    audio.playLoopStationBuffer.mockReturnValueOnce(live);
    triggerSlot('slot-a');
    return { base, live };
}

function residentBuffer(slotId: string): AudioBuffer {
    const bufferId = readSlot(slotId)?.audioBufferId;
    const buffer = bufferId ? audio.buffers.get(bufferId) : undefined;
    if (!buffer) {
        throw new Error('Missing resident loop buffer');
    }
    return buffer;
}

async function playBaseAndCommitOverdub(): Promise<void> {
    playBase();
    const input = capture();
    injectDependencies(beginLoopStationOverdub, { startCapture: vi.fn(() => input.handle) });
    const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
    toggleRecord('slot-a');
    input.firstFrame.resolve(frame);
    await input.handle.firstFrame;
    toggleRecord('slot-a');
    input.complete(createBuffer(2, 80, SAMPLE_RATE), frame);
    await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(2));
}

function nativeReading(overrides: { admission?: { serial: number }; forwardAuthorized?: boolean } = {}) {
    return {
        carrier: 'native',
        status: 'available',
        snapshot: {
            contextSeconds: 22.75,
            songSeconds: 0.25,
            loopWraps: 0,
            admission: { serial: 1 },
            clockIdentity: 'clock-one',
            forwardAuthorized: true,
            geometry: {
                isLooping: false,
                loopStart: 0,
                loopEnd: 3,
                secondsAtBeat: (beat: number) => beat / 2,
                beatAtSeconds: (seconds: number) => seconds * 2,
            },
            ...overrides,
        },
    };
}

describe('Loop Station first-pass Record', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        audio.getCompensationDelay.mockReturnValue(0.003);
        audio.getMixLatencySeconds.mockReturnValue(0.003);
        command.root = 'project-root';
        command.readRoot.mockImplementation(() => ({ loopStation: committedLoopStationStore.value }));
        command.execute.mockImplementation(
            async (
                action: Extract<AppAction, { type: 'editLoopStationSlot' }>,
                options?: { shouldCommit?: () => boolean }
            ) => {
                if (options?.shouldCommit?.() === false) {
                    return;
                }
                const result = await handleEditLoopStationSlot.execute(action);
                if (result?.status === 'written') {
                    await result.afterCommit?.();
                }
            }
        );
        committedLoopStationStore.set({ slots: [] });
        loopStationProjectRevisionStore.set(0);
        contextTime = 23;
        audio.readNativeClock.mockReturnValue({ carrier: 'browser' });
        transportStore.set(defaultTransportState);
        audio.buffers.clear();
        audio.getAudioContext.mockReturnValue({
            sampleRate: SAMPLE_RATE,
            get currentTime() {
                return contextTime;
            },
            baseLatency: 0.002,
            outputLatency: 0.001,
            createBuffer,
        });
        audio.cacheAudioBuffer.mockImplementation(({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => {
            audio.buffers.set(bufferId, buffer);
            return bufferId;
        });
        audio.holdAudioBufferForSession.mockImplementation(
            ({ bufferId, buffer }: { bufferId: string; buffer: AudioBuffer }) => {
                audio.buffers.set(bufferId, buffer);
            }
        );
        audio.openCachedAudioBufferHold.mockImplementation(() => ({ retain: vi.fn(), release: vi.fn() }));
        audio.playLoopStationBuffer.mockImplementation(playback);
        loopStationStore.set({
            slots: [slot('slot-a'), slot('slot-b')],
            sceneCount: 8,
            activeScene: 0,
            armed: true,
            syncToTransport: false,
            fixedLoopLengthBars: 0,
        });
    });

    afterEach(resetLoopStationForProject);

    it.each([false, true])(
        'queues manual Record and Finish at consecutive 3/4 boundaries (cycle: %s)',
        async (cycle) => {
            const input = capture();
            const startCapture = vi.fn(() => input.handle);
            injectDependencies(beginLoopStationFirstPass, { startCapture });
            loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true, recordQuantization: 'bar' });
            transportStore.set({
                ...defaultTransportState,
                isPlaying: true,
                tempo: 120,
                timeSignatureNumerator: 3,
                isLooping: cycle,
                loopStart: 0,
                loopEnd: 3,
            });
            gesture.read.mockReturnValue({
                beat: 1,
                audioTimeSeconds: 23,
                pendingLoopSeam: null,
                seamsCrossed: 0,
            });

            toggleRecord('slot-a');
            expect(readSlot('slot-a')).toMatchObject({ state: 'queuedRecord', layers: [] });
            expect(startCapture).toHaveBeenCalledExactlyOnceWith({
                slotId: 'slot-a',
                trackId: 'track-a',
                inputId: 'chosen-input',
                startFrame: 24000,
                recoveryMetadata: expect.objectContaining({
                    projectId: null,
                    trackName: null,
                    startBeat: expect.any(Number),
                    latencySeconds: expect.any(Number),
                }),
            });
            toggleRecord('slot-a');
            expect(input.handle.stop).not.toHaveBeenCalled();

            const frame = { sampleZeroContextFrame: 24000, sampleRate: SAMPLE_RATE, inputLatencySeconds: 0.002 };
            input.firstFrame.resolve(frame);
            await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));
            contextTime = 24.375;
            gesture.read.mockReturnValue({
                beat: cycle ? 0.75 : 3.75,
                audioTimeSeconds: 24.375,
                pendingLoopSeam: null,
                seamsCrossed: cycle ? 1 : 0,
            });

            toggleRecord('slot-a');
            toggleRecord('slot-a');
            expect(input.handle.stop).toHaveBeenCalledExactlyOnceWith(25508);
            expect(readSlot('slot-a')).toMatchObject({ state: 'queuedFinish', layers: [] });
            input.complete(createBuffer(2, 1508, SAMPLE_RATE), frame);
            await vi.waitFor(() =>
                expect(readSlot('slot-a')).toMatchObject({ state: 'playing', lengthBeats: 3, recordedBeatsPerBar: 3 })
            );
            expect(audio.cacheAudioBuffer).toHaveBeenCalledTimes(1);
            expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({
                buffer: expect.objectContaining({ length: 1500 }),
                trackId: 'track-a',
                volume: 1,
                anchorFrame: 25500,
            });
        }
    );

    it('looks through an off-grid cycle seam to the next bar that will actually sound', () => {
        const startCapture = vi.fn(() => capture().handle);
        injectDependencies(beginLoopStationFirstPass, { startCapture });
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true });
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            timeSignatureNumerator: 3,
            isLooping: true,
            loopStart: 0.75,
            loopEnd: 3.5,
        });
        gesture.read.mockReturnValue({
            beat: 3.25,
            audioTimeSeconds: 23,
            pendingLoopSeam: { audioTimeSeconds: 23.125 },
            seamsCrossed: 0,
        });

        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.state).toBe('queuedRecord');
        expect(startCapture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ startFrame: 24250 }));
    });

    it('leaves a slot empty when a cycle contains no physical bar line', () => {
        const startCapture = vi.fn(() => capture().handle);
        injectDependencies(beginLoopStationFirstPass, { startCapture });
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true });
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            timeSignatureNumerator: 3,
            isLooping: true,
            loopStart: 0.5,
            loopEnd: 2.5,
        });
        gesture.read.mockReturnValue({ beat: 1.25, audioTimeSeconds: 23, pendingLoopSeam: null, seamsCrossed: 0 });

        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.state).toBe('empty');
        expect(startCapture).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledTimes(1);
    });

    it.each(['waiting for native', 'no forward authorization', 'browser hold'])(
        'refuses a queued Record with %s',
        (kind) => {
            const startCapture = vi.fn(() => capture().handle);
            injectDependencies(beginLoopStationFirstPass, { startCapture });
            loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            gesture.read.mockReturnValue({ beat: 1, audioTimeSeconds: null, pendingLoopSeam: null, seamsCrossed: 0 });
            if (kind === 'waiting for native') {
                audio.readNativeClock.mockReturnValue({ carrier: 'native', status: 'unavailable' });
            } else if (kind === 'no forward authorization') {
                audio.readNativeClock.mockReturnValue(nativeReading({ forwardAuthorized: false }));
            }

            toggleRecord('slot-a');
            expect(readSlot('slot-a')?.state).toBe('empty');
            expect(startCapture).not.toHaveBeenCalled();
        }
    );

    it('dates both native boundaries through the admitted recorder correlation', async () => {
        const input = capture();
        const startCapture = vi.fn(() => input.handle);
        injectDependencies(beginLoopStationFirstPass, { startCapture });
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true });
        transportStore.set({ ...defaultTransportState, isPlaying: true, timeSignatureNumerator: 3 });
        audio.readNativeClock.mockReturnValue(nativeReading());
        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.state).toBe('queuedRecord');
        expect(startCapture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ startFrame: 24000 }));

        const frame = { sampleZeroContextFrame: 24_000, sampleRate: SAMPLE_RATE, inputLatencySeconds: 0.002 };
        contextTime = 24.375;
        input.firstFrame.resolve(frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));
        toggleRecord('slot-a');
        expect(input.handle.stop).toHaveBeenCalledExactlyOnceWith(25508);
        input.complete(createBuffer(2, 1508, SAMPLE_RATE), frame);
        await vi.waitFor(() =>
            expect(readSlot('slot-a')).toMatchObject({ state: 'playing', lengthBeats: 3, recordedBeatsPerBar: 3 })
        );
        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({
            buffer: expect.objectContaining({ length: 1500 }),
            trackId: 'track-a',
            volume: 1,
            anchorFrame: 25_500,
        });
        expect(gesture.read).not.toHaveBeenCalled();
    });

    it('starts playback instead of refusing when toggleRecord is pressed on a ready slot', () => {
        const buffer = createBuffer(2, 40, SAMPLE_RATE);
        audio.buffers.set('base', buffer);
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: [
                slot('slot-a', {
                    state: 'ready',
                    audioBufferId: 'base',
                    lengthBeats: 3,
                    layers: [{ id: 'base', layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z' }],
                }),
            ],
        });

        toggleRecord('slot-a');

        expect(readSlot('slot-a')).toMatchObject({ state: 'playing', audioBufferId: 'base' });
        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-a',
            buffer,
            volume: 1,
        });
        expect(notifyUser).not.toHaveBeenCalledWith('This slot already holds a first pass.', 'info');
    });

    it('discards a queued Finish when its native admission is replaced before publication', async () => {
        const input = capture();
        injectDependencies(beginLoopStationFirstPass, { startCapture: vi.fn(() => input.handle) });
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true });
        transportStore.set({ ...defaultTransportState, isPlaying: true, timeSignatureNumerator: 3 });
        audio.readNativeClock.mockReturnValue(nativeReading());
        toggleRecord('slot-a');
        const frame = { sampleZeroContextFrame: 24_000, sampleRate: SAMPLE_RATE, inputLatencySeconds: 0.002 };
        contextTime = 24.375;
        input.firstFrame.resolve(frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));
        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.state).toBe('queuedFinish');

        audio.readNativeClock.mockReturnValue(nativeReading({ admission: { serial: 2 } }));
        input.complete(createBuffer(2, 1508, SAMPLE_RATE), frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('empty'));
        expect(input.handle.dispose).toHaveBeenCalledTimes(1);
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
    });

    it('discards a queued browser take when the same roll reanchors away from its selected bar', async () => {
        const input = capture();
        injectDependencies(beginLoopStationFirstPass, { startCapture: vi.fn(() => input.handle) });
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true });
        transportStore.set({ ...defaultTransportState, isPlaying: true, timeSignatureNumerator: 3 });
        gesture.read.mockReturnValue({ beat: 1, audioTimeSeconds: 23, pendingLoopSeam: null, seamsCrossed: 0 });
        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.state).toBe('queuedRecord');

        gesture.read.mockReturnValue({ beat: 12, audioTimeSeconds: 24, pendingLoopSeam: null, seamsCrossed: 0 });
        input.firstFrame.resolve({ sampleZeroContextFrame: 24_000, sampleRate: SAMPLE_RATE });
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('empty'));
        expect(input.handle.dispose).toHaveBeenCalledTimes(1);
    });

    it('discards a recording browser take when the rolling playhead position is moved', async () => {
        const input = capture();
        injectDependencies(beginLoopStationFirstPass, { startCapture: vi.fn(() => input.handle) });
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true });
        transportStore.set({ ...defaultTransportState, isPlaying: true, timeSignatureNumerator: 3 });
        gesture.read.mockReturnValue({ beat: 1, audioTimeSeconds: 23, pendingLoopSeam: null, seamsCrossed: 0 });
        toggleRecord('slot-a');
        input.firstFrame.resolve({ sampleZeroContextFrame: 24_000, sampleRate: SAMPLE_RATE });
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));

        transportStore.set({ ...transportStore.value!, playheadPosition: 8 });

        expect(readSlot('slot-a')?.state).toBe('empty');
        expect(input.handle.dispose).toHaveBeenCalledTimes(1);
    });

    it.each(['parked', 'sync off', 'global off', 'slot off'])(
        'starts a free recording with quantization %s',
        (policy) => {
            const startCapture = vi.fn(() => capture().handle);
            injectDependencies(beginLoopStationFirstPass, { startCapture });
            loopStationStore.set({
                ...loopStationStore.value!,
                syncToTransport: policy !== 'sync off',
                recordQuantization: policy === 'global off' ? 'off' : 'bar',
                slots: [slot('slot-a', { quantize: policy !== 'slot off' })],
            });
            transportStore.set({ ...defaultTransportState, isPlaying: policy !== 'parked' });
            gesture.read.mockReturnValue({
                beat: 0,
                audioTimeSeconds: 23,
                pendingLoopSeam: null,
                seamsCrossed: 0,
            });
            toggleRecord('slot-a');
            expect(readSlot('slot-a')?.state).toBe('waiting');
            expect(startCapture).toHaveBeenCalledExactlyOnceWith({
                slotId: 'slot-a',
                trackId: 'track-a',
                inputId: 'chosen-input',
                recoveryMetadata: expect.objectContaining({
                    projectId: null,
                    trackName: null,
                    startBeat: expect.any(Number),
                    latencySeconds: expect.any(Number),
                }),
            });
            expect(gesture.read).toHaveBeenCalledTimes(policy === 'parked' ? 0 : 1);
        }
    );

    it('retires a queued Record on transport teardown before a stale input can displace its successor', async () => {
        const old = capture();
        const successor = capture();
        const startCapture = vi.fn().mockReturnValueOnce(old.handle).mockReturnValueOnce(successor.handle);
        injectDependencies(beginLoopStationFirstPass, { startCapture });
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: true, recordQuantization: 'bar' });
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        gesture.read.mockReturnValue({ beat: 1, audioTimeSeconds: 23, pendingLoopSeam: null, seamsCrossed: 0 });
        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.state).toBe('queuedRecord');

        transportStore.set(defaultTransportState);
        expect(readSlot('slot-a')?.state).toBe('empty');
        expect(old.handle.dispose).toHaveBeenCalledTimes(1);
        toggleRecord('slot-a');
        old.firstFrame.resolve(FIRST_FRAME);
        old.complete();
        await old.handle.terminal;
        expect(readSlot('slot-a')).toMatchObject({ state: 'waiting', layers: [] });
        expect(successor.handle.dispose).not.toHaveBeenCalled();
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
    });

    it('waits for the first worklet frame, caches compensated real PCM, and replays the same held buffer', async () => {
        const input = capture();
        const startCapture = vi.fn(() => input.handle);
        injectDependencies(beginLoopStationFirstPass, { startCapture });
        const source = createBuffer(2, 40, SAMPLE_RATE);
        source.getChannelData(0)[16] = 0.8;
        source.getChannelData(1)[19] = -0.6;

        toggleRecord('slot-a');
        expect(startCapture).toHaveBeenCalledExactlyOnceWith({
            slotId: 'slot-a',
            trackId: 'track-a',
            inputId: 'chosen-input',
            recoveryMetadata: expect.objectContaining({
                projectId: null,
                trackName: null,
                startBeat: expect.any(Number),
                latencySeconds: expect.any(Number),
            }),
        });
        expect(readSlot('slot-a')).toMatchObject({ state: 'waiting', layers: [] });
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
        input.firstFrame.resolve(FIRST_FRAME);
        await input.handle.firstFrame;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));

        toggleRecord('slot-a');
        toggleRecord('slot-a');
        expect(input.handle.stop).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toMatchObject({ state: 'finishing', layers: [] });
        expect(loopStationProjectRevisionStore.value).toBe(0);
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
        input.complete(source);
        await input.handle.terminal;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('playing'));

        expect(loopStationProjectRevisionStore.value).toBe(1);
        const committed = readSlot('slot-a');
        expect(committed).toMatchObject({
            state: 'playing',
            lengthBeats: 0.064,
            recordedBeatsPerBar: 4,
            layers: [{ layerIndex: 0 }],
        });
        const bufferId = committed?.audioBufferId;
        const buffer = bufferId && audio.buffers.get(bufferId);
        if (!buffer) {
            throw new Error('The committed slot did not own resident PCM');
        }
        expect(buffer.length).toBe(32);
        // 2 ms base + 1 ms output + 3 ms track alignment + 2 ms input at 1 kHz.
        expect(buffer.getChannelData(0)[8]).toBeCloseTo(0.8);
        expect(buffer.getChannelData(1)[11]).toBeCloseTo(-0.6);
        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({ trackId: 'track-a', buffer, volume: 1 });
        const firstPlayback = audio.playLoopStationBuffer.mock.results[0]?.value as ReturnType<typeof playback>;
        stopSlot('slot-a');
        expect(firstPlayback.stop).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toMatchObject({ state: 'stopped', audioBufferId: bufferId });
        triggerSlot('slot-a');
        expect(audio.playLoopStationBuffer).toHaveBeenLastCalledWith({ trackId: 'track-a', buffer, volume: 1 });
        expect(audio.playLoopStationBuffer).toHaveBeenCalledTimes(2);
    });

    it('ignores a late grant and terminal after Stop while a successor owns the slot', async () => {
        const old = capture();
        const current = capture();
        injectDependencies(beginLoopStationFirstPass, {
            startCapture: vi.fn().mockReturnValueOnce(old.handle).mockReturnValueOnce(current.handle),
        });

        toggleRecord('slot-a');
        stopSlot('slot-a');
        expect(old.handle.dispose).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        toggleRecord('slot-a');
        old.firstFrame.resolve(FIRST_FRAME);
        old.complete();
        await Promise.all([old.handle.firstFrame, old.handle.terminal]);

        expect(readSlot('slot-a')).toMatchObject({ state: 'waiting', layers: [] });
        expect(current.handle.stop).not.toHaveBeenCalled();
        expect(current.handle.dispose).not.toHaveBeenCalled();
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
    });

    it('finalizes only one slot while another continues and cancels its terminal on Clear', async () => {
        const first = capture();
        const second = capture();
        injectDependencies(beginLoopStationFirstPass, {
            startCapture: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(second.handle),
        });
        toggleRecord('slot-a');
        toggleRecord('slot-b');
        first.firstFrame.resolve(FIRST_FRAME);
        second.firstFrame.resolve(FIRST_FRAME);
        await Promise.all([first.handle.firstFrame, second.handle.firstFrame]);
        await vi.waitFor(() => {
            expect(readSlot('slot-a')?.state).toBe('recording');
            expect(readSlot('slot-b')?.state).toBe('recording');
        });
        toggleRecord('slot-a');
        expect(first.handle.stop).toHaveBeenCalledTimes(1);
        expect(second.handle.stop).not.toHaveBeenCalled();
        expect(readSlot('slot-b')?.state).toBe('recording');

        await clearSlot('slot-a');
        first.complete();
        await first.handle.terminal;
        expect(first.handle.dispose).toHaveBeenCalledTimes(1);
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        stopAllSlots();
        expect(second.handle.dispose).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-b')).toMatchObject({ state: 'empty', layers: [] });
    });

    it('returns to empty and announces a failed or too-short pass without publishing a buffer', async () => {
        const rejected = capture();
        const short = capture();
        injectDependencies(beginLoopStationFirstPass, {
            startCapture: vi.fn().mockReturnValueOnce(rejected.handle).mockReturnValueOnce(short.handle),
        });
        toggleRecord('slot-a');
        rejected.firstFrame.reject(new Error('Permission denied'));
        rejected.terminal.resolve({ kind: 'failed', reason: 'Permission denied' });
        await expect(rejected.handle.firstFrame).rejects.toThrow('Permission denied');
        await rejected.handle.terminal;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('empty'));

        toggleRecord('slot-a');
        short.firstFrame.resolve(FIRST_FRAME);
        await short.handle.firstFrame;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));
        toggleRecord('slot-a');
        short.complete(createBuffer(2, 4, SAMPLE_RATE));
        await short.handle.terminal;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('empty'));

        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        expect(notifyUser).toHaveBeenCalledTimes(2);
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
    });

    it('restarts a legacy stopped slot with zero layers and cancels its pending capture on project reset', async () => {
        loopStationStore.set({ ...loopStationStore.value!, slots: [slot('slot-a', { state: 'stopped' })] });
        const input = capture();
        injectDependencies(beginLoopStationFirstPass, { startCapture: vi.fn(() => input.handle) });
        toggleRecord('slot-a');
        expect(readSlot('slot-a')).toMatchObject({ state: 'waiting', layers: [] });
        resetLoopStationForProject();
        input.firstFrame.resolve(FIRST_FRAME);
        input.complete();
        await Promise.all([input.handle.firstFrame, input.handle.terminal]);
        expect(input.handle.dispose).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toBeUndefined();
        expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
    });

    it.each(['clear', 'reset'] as const)(
        'retains multi-wrap overdub history until %s releases both holds',
        async (operation) => {
            const { base, live } = playBase();
            const input = capture();
            const startCapture = vi.fn(() => input.handle);
            injectDependencies(beginLoopStationOverdub, { startCapture });
            const originalOwner = loopSlotAudio.get('slot-a');
            const preDubLayers = structuredClone(readSlot('slot-a')?.layers);
            expect(preDubLayers).toHaveLength(1);
            const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
            const recorded = createBuffer(2, 80, SAMPLE_RATE);
            recorded.getChannelData(0).set([0.2], 12);
            recorded.getChannelData(0).set([0.1], 52);
            recorded.getChannelData(1).set([0.1], 12);
            recorded.getChannelData(1).set([-0.2], 52);

            toggleRecord('slot-a', 50);
            expect(readSlot('slot-a')?.state).toBe('overdubbing');
            expect(startCapture).toHaveBeenCalledExactlyOnceWith({
                slotId: 'slot-a',
                trackId: 'track-a',
                inputId: 'chosen-input',
                prepareLivePreview: expect.any(Function),
                recoveryMetadata: expect.objectContaining({
                    projectId: null,
                    trackName: null,
                    startBeat: expect.any(Number),
                    latencySeconds: expect.any(Number),
                }),
            });
            expect(live.stop).not.toHaveBeenCalled();

            live.isSounding.mockReturnValue(false);
            toggleRecord('slot-a');
            expect(readSlot('slot-a')).toMatchObject({ state: 'playing', audioBufferId: 'base' });
            live.isSounding.mockReturnValue(true);
            expect(input.handle.stop).toHaveBeenCalledExactlyOnceWith();
            expect(live.prepareBufferReplacement).not.toHaveBeenCalled();
            toggleRecord('slot-a', 0);
            expect(startCapture).toHaveBeenCalledTimes(1);

            // Stopping may reveal the first processor frame before the terminal PCM arrives.
            input.firstFrame.resolve(frame);
            input.complete(recorded, frame);
            await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(2));
            const committedLayers = structuredClone(readSlot('slot-a')?.layers);
            const owner = loopSlotAudio.get('slot-a');
            expect(owner).toBe(originalOwner);
            if (owner?.kind !== 'loop' || !owner.history) {
                throw new Error('The loop has no retained pre-overdub PCM');
            }
            const snapshot = audio.buffers.get(owner.history.bufferId);
            if (!snapshot) {
                throw new Error('Missing snapshot buffer');
            }
            const mixed = audio.buffers.get(owner.bufferId);
            expect(snapshot).not.toBe(base);
            expect(snapshot).not.toBe(mixed);
            expect(owner.bufferId).not.toBe('base');
            expect(mixed?.getChannelData(0)[12]).toBeCloseTo(0.3);
            expect(mixed?.getChannelData(1)[12]).toBeCloseTo(-0.2);
            expect(snapshot.getChannelData(0)).toEqual(base.getChannelData(0));
            expect(snapshot.getChannelData(1)).toEqual(base.getChannelData(1));
            expect(live.prepareBufferReplacement).toHaveBeenCalledExactlyOnceWith(mixed);

            await changeLoopHistory('slot-a', 'undo');
            expect(readSlot('slot-a')?.layers).toEqual(preDubLayers);
            expect(residentBuffer('slot-a')).toBe(snapshot);
            expect(live.replaceBuffer).toHaveBeenLastCalledWith(snapshot);
            await changeLoopHistory('slot-a', 'redo');
            expect(readSlot('slot-a')?.layers).toEqual(committedLayers);
            expect(live.replaceBuffer).toHaveBeenLastCalledWith(mixed);
            stopSlot('slot-a');
            await changeLoopHistory('slot-a', 'undo');
            expect(readSlot('slot-a')?.layers).toEqual(preDubLayers);
            expect(residentBuffer('slot-a')).toBe(snapshot);
            triggerSlot('slot-a');
            expect(readSlot('slot-a')?.layers).toEqual(preDubLayers);
            expect(audio.playLoopStationBuffer).toHaveBeenLastCalledWith({
                trackId: 'track-a',
                buffer: snapshot,
                volume: 1,
            });
            const current = loopSlotAudio.get('slot-a');
            if (current?.kind !== 'loop' || !current.history) {
                throw new Error('Missing retained loop history');
            }
            const currentHold = current.cacheHold;
            const alternateHold = current.history.cacheHold;
            expect(currentHold.release).not.toHaveBeenCalled();
            expect(alternateHold.release).not.toHaveBeenCalled();
            if (operation === 'clear') {
                await clearSlot('slot-a');
            } else {
                resetLoopStationForProject();
            }
            expect(currentHold.release).toHaveBeenCalledExactlyOnceWith();
            expect(alternateHold.release).toHaveBeenCalledExactlyOnceWith();
            expect(loopSlotAudio.has('slot-a')).toBe(false);
        }
    );

    it('drops overdub history when Clear empties an overdubbed pad', async () => {
        await playBaseAndCommitOverdub();
        expect(readSlot('slot-a')).toMatchObject({ overdubHistory: 'undo' });

        await clearSlot('slot-a');

        expect(readSlot('slot-a')).toMatchObject({
            state: 'empty',
            lengthBeats: 0,
            layers: [],
            loopCount: 0,
            volume: 1,
            quantize: true,
        });
        expect(readSlot('slot-a')).not.toHaveProperty('audioBufferId');
        expect(readSlot('slot-a')).not.toHaveProperty('overdubHistory');
    });

    it('drops redo history when Clear follows Undo Last Layer', async () => {
        await playBaseAndCommitOverdub();
        await changeLoopHistory('slot-a', 'undo');
        expect(readSlot('slot-a')).toMatchObject({ overdubHistory: 'redo' });

        await clearSlot('slot-a');

        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [], loopCount: 0 });
        expect(readSlot('slot-a')).not.toHaveProperty('overdubHistory');
    });

    it('lets Undo Last Layer remove a new first pass after Clear erased an overdub', async () => {
        await playBaseAndCommitOverdub();
        expect(readSlot('slot-a')).toMatchObject({ overdubHistory: 'undo' });
        await clearSlot('slot-a');
        expect(readSlot('slot-a')).not.toHaveProperty('overdubHistory');
        loopStationStore.set({ ...loopStationStore.value!, syncToTransport: false });
        const input = capture();
        injectDependencies(beginLoopStationFirstPass, { startCapture: vi.fn(() => input.handle) });

        toggleRecord('slot-a');
        input.firstFrame.resolve(FIRST_FRAME);
        await input.handle.firstFrame;
        await vi.waitFor(() => expect(readSlot('slot-a')?.state).toBe('recording'));
        toggleRecord('slot-a');
        input.complete(createBuffer(2, 40, SAMPLE_RATE));
        await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(1));

        const firstPassBufferId = readSlot('slot-a')?.audioBufferId;
        if (!firstPassBufferId) {
            throw new Error('The new first pass did not own resident audio');
        }
        expect(readSlot('slot-a')).not.toHaveProperty('overdubHistory');
        command.execute.mockClear();

        await undoLastLayer('slot-a');

        expect(command.execute).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'editLoopStationSlot',
                payload: { kind: 'clear', slotId: 'slot-a', expectedBufferId: firstPassBufferId },
            },
            expect.objectContaining({ skipUndo: false })
        );
        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        expect(committedLoopStationStore.value?.slots).toEqual([]);
    });

    it('retains history across an aborted later Dub and permits retry after a failed swap', async () => {
        const { live } = playBase();
        const first = capture();
        const later = capture();
        injectDependencies(beginLoopStationOverdub, {
            startCapture: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(later.handle),
        });
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        toggleRecord('slot-a');
        first.firstFrame.resolve(frame);
        await first.handle.firstFrame;
        toggleRecord('slot-a');
        first.complete(createBuffer(2, 80, SAMPLE_RATE), frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.overdubHistory).toBe('undo'));
        const committed = readSlot('slot-a')?.audioBufferId;
        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.overdubHistory).toBe('pending');
        await changeLoopHistory('slot-a', 'undo');
        expect(readSlot('slot-a')?.audioBufferId).toBe(committed);
        stopAllSlots();
        expect(later.handle.dispose).toHaveBeenCalledTimes(1);
        expect(readSlot('slot-a')).toMatchObject({ state: 'stopped', overdubHistory: 'undo' });
        triggerSlot('slot-a');
        const replay = loopSlotAudio.get('slot-a');
        if (replay?.kind !== 'loop' || !replay.playing) {
            throw new Error('Missing playback');
        }
        const active = replay.playing;
        vi.mocked(active.replaceBuffer).mockImplementationOnce(() => {
            throw new Error('replacement failed');
        });
        await changeLoopHistory('slot-a', 'undo');
        expect(readSlot('slot-a')).toMatchObject({ audioBufferId: committed, overdubHistory: 'undo' });
        await changeLoopHistory('slot-a', 'undo');
        expect(readSlot('slot-a')?.overdubHistory).toBe('redo');
        expect(live.stop).toHaveBeenCalledTimes(1);
    });

    it('keeps the prior loop and releases speculative holds if snapshot caching fails', async () => {
        const { base, live } = playBase();
        const input = capture();
        injectDependencies(beginLoopStationOverdub, { startCapture: vi.fn(() => input.handle) });
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        toggleRecord('slot-a');
        input.firstFrame.resolve(frame);
        await input.handle.firstFrame;
        toggleRecord('slot-a');
        audio.holdAudioBufferForSession.mockImplementationOnce(() => {
            throw new Error('cache unavailable');
        });
        input.complete(createBuffer(2, 80, SAMPLE_RATE), frame);
        await vi.waitFor(() => expect(input.handle.dispose).toHaveBeenCalledTimes(1));
        expect(readSlot('slot-a')).toMatchObject({ audioBufferId: 'base', state: 'playing' });
        expect(audio.buffers.get('base')).toBe(base);
        expect(live.prepareBufferReplacement).not.toHaveBeenCalled();
        expect(audio.openCachedAudioBufferHold.mock.results[0]?.value.release).not.toHaveBeenCalled();
        expect(audio.openCachedAudioBufferHold.mock.results[1]?.value.release).toHaveBeenCalledTimes(1);
        expect(audio.openCachedAudioBufferHold.mock.results[2]?.value.release).toHaveBeenCalledTimes(1);
        expect(audio.openCachedAudioBufferHold.mock.results[3]?.value.release).toHaveBeenCalledTimes(1);
    });

    it('replaces history only when a later Dub commits over the current audio', async () => {
        const { base } = playBase();
        const first = capture();
        const second = capture();
        injectDependencies(beginLoopStationOverdub, {
            startCapture: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(second.handle),
        });
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        const commit = async (input: ReturnType<typeof capture>, value: number) => {
            toggleRecord('slot-a');
            input.firstFrame.resolve(frame);
            await input.handle.firstFrame;
            toggleRecord('slot-a');
            const pcm = createBuffer(2, 80, SAMPLE_RATE);
            pcm.getChannelData(0).fill(value);
            pcm.getChannelData(1).fill(-value);
            input.complete(pcm, frame);
        };
        await commit(first, 0.1);
        await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(2));
        const firstLayers = structuredClone(readSlot('slot-a')?.layers);
        const firstMix = residentBuffer('slot-a');
        expect(firstMix.getChannelData(0)).not.toEqual(base.getChannelData(0));
        await commit(second, 0.2);
        await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(3));
        await changeLoopHistory('slot-a', 'undo');
        const restored = residentBuffer('slot-a');
        expect(readSlot('slot-a')?.layers).toEqual(firstLayers);
        expect(restored.getChannelData(0)).toEqual(firstMix.getChannelData(0));
        expect(restored.getChannelData(1)).toEqual(firstMix.getChannelData(1));
    });

    it.each(['stop', 'clear', 'reset'])(
        'disposes only the old capture and ignores its late PCM after %s',
        async (operation) => {
            const { base, live } = playBase();
            const old = capture();
            const next = capture();
            const startCapture = vi.fn().mockReturnValueOnce(old.handle).mockReturnValueOnce(next.handle);
            injectDependencies(beginLoopStationOverdub, { startCapture });
            const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
            toggleRecord('slot-a');
            old.firstFrame.resolve(frame);
            await old.handle.firstFrame;
            toggleRecord('slot-a');

            if (operation === 'stop') {
                stopSlot('slot-a');
                triggerSlot('slot-a');
            } else {
                if (operation === 'clear') {
                    await clearSlot('slot-a');
                } else {
                    resetLoopStationForProject();
                }
                playBase();
            }
            expect(old.handle.dispose).toHaveBeenCalledExactlyOnceWith();
            expect(live.stop).toHaveBeenCalledExactlyOnceWith();
            toggleRecord('slot-a');
            old.complete(createBuffer(2, 40, SAMPLE_RATE), frame);
            await old.handle.terminal;
            expect(readSlot('slot-a')).toMatchObject({ state: 'overdubbing', audioBufferId: 'base' });
            expect(readSlot('slot-a')?.layers).toHaveLength(1);
            expect(next.handle.dispose).not.toHaveBeenCalled();
            expect(next.handle.stop).not.toHaveBeenCalled();
            expect(live.prepareBufferReplacement).not.toHaveBeenCalled();
            expect(audio.cacheAudioBuffer).not.toHaveBeenCalled();
            expect(audio.buffers.get('base') === base).toBe(operation === 'stop');
        }
    );

    it.each(['cancelled commit', 'outgoing root'])(
        'disposes a prepared overdub candidate without replacing authoritative PCM after %s',
        async (outcome) => {
            const replacesRoot = outcome === 'outgoing root';
            const { live } = playBase();
            const base = committedLoopStationStore.value?.slots[0];
            const old = capture();
            const readyToPublish = Promise.withResolvers<void>();
            const allowPublication = Promise.withResolvers<void>();
            const settled = Promise.withResolvers<void>();
            const candidate = { commit: vi.fn(), cancel: vi.fn() };
            live.prepareBufferReplacement.mockReturnValueOnce(candidate);
            const execute = command.execute.getMockImplementation();
            if (!execute) {
                throw new Error('Missing test command runner');
            }
            command.execute.mockImplementationOnce(async (...args) => {
                readyToPublish.resolve();
                await allowPublication.promise;
                if (replacesRoot) {
                    await execute(...args);
                }
                settled.resolve();
            });
            injectDependencies(beginLoopStationOverdub, { startCapture: vi.fn(() => old.handle) });
            const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
            toggleRecord('slot-a');
            old.firstFrame.resolve(frame);
            await old.handle.firstFrame;
            toggleRecord('slot-a');
            old.complete(createBuffer(2, 40, SAMPLE_RATE), frame);
            await readyToPublish.promise;

            if (replacesRoot) {
                command.root = 'replacement-project';
                resetLoopStationForProject();
                committedLoopStationStore.set({ slots: [] });
            }
            allowPublication.resolve();
            await settled.promise;
            await vi.waitFor(() => expect(candidate.cancel).toHaveBeenCalledExactlyOnceWith());
            expect(candidate.commit).not.toHaveBeenCalled();
            expect(loopStationProjectRevisionStore.value).toBe(0);
            expect(committedLoopStationStore.value?.slots).toEqual(replacesRoot ? [] : [base]);
            expect(loopStationStore.value?.slots.map((pad) => pad.id)).toEqual(replacesRoot ? [] : ['slot-a']);
            expect(live.stop).toHaveBeenCalledTimes(replacesRoot ? 1 : 0);
        }
    );

    it('preserves a pad’s controls through Clear and its inverse', async () => {
        playBase();
        const current = committedLoopStationStore.value?.slots[0];
        const pad = readSlot('slot-a');
        if (!current || !pad || !loopStationStore.value) {
            throw new Error('Missing committed pad fixture');
        }
        const controls = { volume: 0.6, quantize: false };
        committedLoopStationStore.set({ slots: [{ ...current, ...controls }] });
        loopStationStore.set({ ...loopStationStore.value, slots: [{ ...pad, ...controls }] });
        const clear = {
            type: 'editLoopStationSlot',
            payload: { kind: 'clear', slotId: pad.id, expectedBufferId: current.audioBufferId },
        } as const;
        const { inverseAction } = handleEditLoopStationSlot.describe(clear);
        if (inverseAction?.type !== 'editLoopStationSlot') {
            throw new Error('Clear did not describe its slot inverse');
        }

        await clearSlot(pad.id);
        expect(readSlot(pad.id)).toMatchObject({ ...controls, state: 'empty', layers: [], lengthBeats: 0 });
        expect(committedLoopStationStore.value?.slots).toEqual([]);

        const restoration = await handleEditLoopStationSlot.execute(inverseAction, {
            actions: [inverseAction],
            actionIndex: 0,
            replaysRecordedHistory: true,
        });
        expect(restoration?.status).toBe('written');
        await restoration?.afterCommit?.();
        expect(readSlot(pad.id)).toMatchObject({ ...controls, state: 'stopped', audioBufferId: current.audioBufferId });
    });

    it('keeps the existing loop playing when overdub feedback is outside its range', () => {
        playBase();
        const startCapture = vi.fn(() => capture().handle);
        injectDependencies(beginLoopStationOverdub, { startCapture });
        for (const invalid of [-1, 101, Number.NaN]) {
            toggleRecord('slot-a', invalid);
        }
        expect(startCapture).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledTimes(3);
        expect(readSlot('slot-a')).toMatchObject({ state: 'playing', audioBufferId: 'base' });
    });

    it('releases the live hold when Undo Last Layer removes the committed first pass', async () => {
        const { live } = playBase();
        await undoLastLayer('slot-a');

        expect(command.execute).toHaveBeenCalledExactlyOnceWith(
            { type: 'editLoopStationSlot', payload: { kind: 'clear', slotId: 'slot-a', expectedBufferId: 'base' } },
            expect.objectContaining({ skipUndo: false })
        );
        expect(committedLoopStationStore.value?.slots).toEqual([]);
        expect(readSlot('slot-a')).toMatchObject({ state: 'empty', layers: [] });
        expect(readSlot('slot-a')).not.toHaveProperty('audioBufferId');
        expect(live.stop).toHaveBeenCalledExactlyOnceWith();
        expect(audio.openCachedAudioBufferHold.mock.results[0]?.value.release).toHaveBeenCalledExactlyOnceWith();
    });

    it('keeps the committed stereo mix stopped and replayable when the post-commit handoff fails', async () => {
        const { live } = playBase();
        const first = capture();
        const failed = capture();
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        const cancel = vi.fn();
        injectDependencies(beginLoopStationOverdub, {
            startCapture: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(failed.handle),
        });
        toggleRecord('slot-a');
        first.firstFrame.resolve(frame);
        await first.handle.firstFrame;
        toggleRecord('slot-a');
        first.complete(createBuffer(2, 40, SAMPLE_RATE), frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(2));
        const firstCommitted = committedLoopStationStore.value?.slots[0];
        if (!firstCommitted) {
            throw new Error('The first overdub was not committed');
        }
        const preDubLayers = structuredClone(readSlot('slot-a')?.layers);
        const ownerBeforeFailure = loopSlotAudio.get('slot-a');
        if (ownerBeforeFailure?.kind !== 'loop' || !ownerBeforeFailure.history) {
            throw new Error('The first overdub did not keep its loop owner and history');
        }
        const oldOwnerHold = ownerBeforeFailure.cacheHold;
        const oldHistoryHold = ownerBeforeFailure.history.cacheHold;

        live.prepareBufferReplacement.mockReturnValueOnce({
            commit: vi.fn(() => {
                throw new Error('Could not activate the staged source');
            }),
            cancel,
        });
        toggleRecord('slot-a');
        failed.firstFrame.resolve(frame);
        await failed.handle.firstFrame;
        toggleRecord('slot-a');
        failed.complete(createBuffer(2, 40, SAMPLE_RATE), frame);

        await vi.waitFor(() => expect(cancel).toHaveBeenCalledExactlyOnceWith());
        const committed = committedLoopStationStore.value?.slots[0];
        if (!committed) {
            throw new Error('The finished overdub was not committed');
        }
        expect(committed.audioBufferId).not.toBe(firstCommitted.audioBufferId);
        expect(committed.layers).toHaveLength(3);
        expect(committed.layers.at(-1)?.mixedOverdub).toBe(true);
        expect(readSlot('slot-a')).toMatchObject({
            ...committed,
            state: 'stopped',
            overdubHistory: 'undo',
        });

        const owner = loopSlotAudio.get('slot-a');
        expect(owner).toBe(ownerBeforeFailure);
        if (owner?.kind !== 'loop' || !owner.history) {
            throw new Error('The failed handoff left the committed loop without its owner');
        }
        const holds = audio.openCachedAudioBufferHold.mock.results.map((result) => result.value);
        expect(owner.playing).toBeNull();
        expect(owner.bufferId).toBe(committed.audioBufferId);
        expect(owner.cacheHold).toBe(holds[4]);
        expect(owner.history).toMatchObject({
            bufferId: firstCommitted.audioBufferId,
            layers: preDubLayers,
            direction: 'undo',
            root: 'project-root',
        });
        expect(owner.history.cacheHold).toBe(holds[5]);
        expect(holds[0]?.release).toHaveBeenCalledTimes(1);
        expect(oldOwnerHold.release).toHaveBeenCalledExactlyOnceWith();
        expect(oldHistoryHold.release).toHaveBeenCalledExactlyOnceWith();
        expect(holds[3]?.release).toHaveBeenCalledTimes(1);
        expect(holds[4]?.release).not.toHaveBeenCalled();
        expect(holds[5]?.release).not.toHaveBeenCalled();
        expect(holds[6]?.release).toHaveBeenCalledExactlyOnceWith();
        expect(cancel).toHaveBeenCalledExactlyOnceWith();
        expect(notifyUser).toHaveBeenCalledWith(
            'The overdub was saved, but the new loop could not start playing. It is stopped and can be replayed or undone.',
            'warning'
        );
        expect(notifyUser).not.toHaveBeenCalledWith(
            'The overdub could not be recorded. The existing loop is still available.',
            'error'
        );
        expect(live.stop).toHaveBeenCalledExactlyOnceWith();
        expect(audio.playLoopStationBuffer).toHaveBeenCalledTimes(1);
        const mixed = audio.buffers.get(committed.audioBufferId);
        expect(mixed).toMatchObject({ numberOfChannels: 2, length: 40, sampleRate: SAMPLE_RATE });

        await changeLoopHistory('slot-a', 'undo');
        expect(readSlot('slot-a')).toMatchObject({
            audioBufferId: firstCommitted.audioBufferId,
            layers: preDubLayers,
            overdubHistory: 'redo',
        });
        const afterUndo = loopSlotAudio.get('slot-a');
        if (afterUndo?.kind !== 'loop' || !afterUndo.history) {
            throw new Error('Undo did not keep the loop owner and history');
        }
        expect(afterUndo.bufferId).toBe(firstCommitted.audioBufferId);
        expect(afterUndo.cacheHold).toBe(holds[5]);
        expect(afterUndo.history).toMatchObject({
            bufferId: committed.audioBufferId,
            layers: committed.layers,
            direction: 'redo',
        });

        await changeLoopHistory('slot-a', 'redo');
        expect(readSlot('slot-a')).toMatchObject({
            audioBufferId: committed.audioBufferId,
            layers: committed.layers,
            overdubHistory: 'undo',
        });
        const afterRedo = loopSlotAudio.get('slot-a');
        if (afterRedo?.kind !== 'loop' || !afterRedo.history) {
            throw new Error('Redo did not keep the loop owner and history');
        }
        expect(afterRedo.bufferId).toBe(committed.audioBufferId);
        expect(afterRedo.cacheHold).toBe(holds[4]);
        expect(afterRedo.history).toMatchObject({
            bufferId: firstCommitted.audioBufferId,
            layers: preDubLayers,
            direction: 'undo',
        });

        triggerSlot('slot-a');
        expect(audio.playLoopStationBuffer).toHaveBeenLastCalledWith({
            trackId: committed.trackId,
            volume: committed.volume,
            buffer: mixed,
        });
        expect(readSlot('slot-a')).toMatchObject({ state: 'playing', audioBufferId: committed.audioBufferId });
    });

    it('keeps the exact loop playing and its hold intact through input and scheduling failures', async () => {
        const { base, live } = playBase();
        const rejected = capture();
        const swapFailed = capture();
        const startCapture = vi.fn().mockReturnValueOnce(rejected.handle).mockReturnValueOnce(swapFailed.handle);
        injectDependencies(beginLoopStationOverdub, { startCapture });
        const owner = loopSlotAudio.get('slot-a');
        toggleRecord('slot-a');
        rejected.firstFrame.reject(new Error('Input permission denied'));
        rejected.terminal.resolve({ kind: 'failed', reason: 'Input permission denied' });
        await vi.waitFor(() => expect(rejected.handle.dispose).toHaveBeenCalledTimes(1));
        expect(readSlot('slot-a')).toMatchObject({ state: 'playing', audioBufferId: 'base' });
        expect(loopSlotAudio.get('slot-a')).toBe(owner);
        expect(live.prepareBufferReplacement).not.toHaveBeenCalled();

        toggleRecord('slot-a');
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        swapFailed.firstFrame.resolve(frame);
        await swapFailed.handle.firstFrame;
        toggleRecord('slot-a');
        live.prepareBufferReplacement.mockImplementationOnce(() => {
            throw new Error('The new source failed to start');
        });
        swapFailed.complete(createBuffer(2, 40, SAMPLE_RATE), frame);
        await vi.waitFor(() => expect(swapFailed.handle.dispose).toHaveBeenCalledTimes(1));
        expect(readSlot('slot-a')).toMatchObject({ state: 'playing', audioBufferId: 'base' });
        expect(readSlot('slot-a')?.layers).toHaveLength(1);
        expect(loopSlotAudio.get('slot-a')).toBe(owner);
        expect(audio.buffers.get('base')).toBe(base);
        expect(live.stop).not.toHaveBeenCalled();
        expect(audio.openCachedAudioBufferHold.mock.results[0]?.value.release).not.toHaveBeenCalled();
        expect(audio.openCachedAudioBufferHold.mock.results[1]?.value.release).toHaveBeenCalledExactlyOnceWith();
        expect(audio.openCachedAudioBufferHold.mock.results[2]?.value.release).toHaveBeenCalledExactlyOnceWith();
        expect(audio.openCachedAudioBufferHold.mock.results[3]?.value.release).toHaveBeenCalledExactlyOnceWith();
    });

    it.each(['triggerPad', 'toggleRecord'] as const)(
        'uses stored overdubFeedback via %s without persisting it and drops it on Clear',
        async (entryPoint) => {
            const { live } = playBase();
            const input = capture();
            injectDependencies(beginLoopStationOverdub, { startCapture: vi.fn(() => input.handle) });
            const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
            const recorded = createBuffer(2, 40, SAMPLE_RATE);
            recorded.getChannelData(0)[12] = 0.2;

            setSlotOverdubFeedback('slot-a', 50);
            expect(readSlot('slot-a')?.overdubFeedback).toBe(50);
            expect('overdubFeedback' in committedLoopStationStore.value!.slots[0]!).toBe(false);

            const pressRecord = () => {
                if (entryPoint === 'triggerPad') {
                    triggerPad({ row: 0, column: 0, record: true });
                } else {
                    toggleRecord('slot-a');
                }
            };

            pressRecord();
            expect(live.openOverdubPreview).toHaveBeenCalledWith(expect.objectContaining({ feedback: 0.5 }));
            input.firstFrame.resolve(frame);
            await input.handle.firstFrame;
            pressRecord();
            input.complete(recorded, frame);
            await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(2));

            const mixed = residentBuffer('slot-a');
            expect(mixed.getChannelData(0)[12]).toBeCloseTo(0.4);
            expect(mixed.getChannelData(1)[12]).toBeCloseTo(-0.1);
            expect('overdubFeedback' in committedLoopStationStore.value!.slots[0]!).toBe(false);

            await clearSlot('slot-a');

            expect(readSlot('slot-a')?.overdubFeedback).toBeUndefined();
            expect(readSlot('slot-a')).not.toHaveProperty('overdubFeedback');
        }
    );

    it('prefers an explicit toggleRecord feedback argument over stored slot overdubFeedback', async () => {
        const { live } = playBase();
        const input = capture();
        injectDependencies(beginLoopStationOverdub, { startCapture: vi.fn(() => input.handle) });
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        const recorded = createBuffer(2, 40, SAMPLE_RATE);
        recorded.getChannelData(0)[12] = 0.2;

        setSlotOverdubFeedback('slot-a', 50);
        toggleRecord('slot-a', 25);

        expect(live.openOverdubPreview).toHaveBeenCalledWith(expect.objectContaining({ feedback: 0.25 }));
        input.firstFrame.resolve(frame);
        await input.handle.firstFrame;
        toggleRecord('slot-a');
        input.complete(recorded, frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(2));

        const mixed = residentBuffer('slot-a');
        expect(mixed.getChannelData(0)[12]).toBeCloseTo(0.3);
        expect(mixed.getChannelData(1)[12]).toBeCloseTo(-0.05);
    });

    it('keeps an active overdub at its starting feedback and applies updates next pass', async () => {
        const { live } = playBase();
        const first = capture();
        const second = capture();
        injectDependencies(beginLoopStationOverdub, {
            startCapture: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(second.handle),
        });
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        const recordedFirst = createBuffer(2, 40, SAMPLE_RATE);
        recordedFirst.getChannelData(0)[12] = 0.2;
        const recordedSecond = createBuffer(2, 40, SAMPLE_RATE);
        recordedSecond.getChannelData(0)[12] = 0.2;

        setSlotOverdubFeedback('slot-a', 50);
        toggleRecord('slot-a');
        expect(readSlot('slot-a')?.state).toBe('overdubbing');
        expect(live.openOverdubPreview).toHaveBeenNthCalledWith(1, expect.objectContaining({ feedback: 0.5 }));

        setSlotOverdubFeedback('slot-a', 20);
        first.firstFrame.resolve(frame);
        await first.handle.firstFrame;
        toggleRecord('slot-a');
        first.complete(recordedFirst, frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(2));

        const firstMix = residentBuffer('slot-a');
        expect(firstMix.getChannelData(0)[12]).toBeCloseTo(0.4);
        expect(firstMix.getChannelData(1)[12]).toBeCloseTo(-0.1);

        toggleRecord('slot-a');
        expect(live.openOverdubPreview).toHaveBeenNthCalledWith(2, expect.objectContaining({ feedback: 0.2 }));
        second.firstFrame.resolve(frame);
        await second.handle.firstFrame;
        toggleRecord('slot-a');
        second.complete(recordedSecond, frame);
        await vi.waitFor(() => expect(readSlot('slot-a')?.layers).toHaveLength(3));

        const secondMix = residentBuffer('slot-a');
        expect(secondMix.getChannelData(0)[12]).toBeCloseTo(0.28);
        expect(secondMix.getChannelData(1)[12]).toBeCloseTo(-0.02);
    });

    it('refuses a corrupted stored overdubFeedback outside range and keeps the loop playing', () => {
        playBase();
        const startCapture = vi.fn(() => capture().handle);
        injectDependencies(beginLoopStationOverdub, { startCapture });
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: loopStationStore.value!.slots.map((pad) =>
                pad.id === 'slot-a' ? { ...pad, overdubFeedback: 101 } : pad
            ),
        });

        toggleRecord('slot-a');

        expect(startCapture).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith('Overdub feedback must be between 0 and 100%.', 'warning');
        expect(readSlot('slot-a')).toMatchObject({ state: 'playing', audioBufferId: 'base' });
    });

    it('mixes a partial overdub take, commits temp file removal, and preserves the temp file on commit failure', async () => {
        playBase();
        const first = capture();
        const second = capture();
        injectDependencies(beginLoopStationOverdub, {
            startCapture: vi.fn().mockReturnValueOnce(first.handle).mockReturnValueOnce(second.handle),
        });
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };

        toggleRecord('slot-a');
        first.firstFrame.resolve(frame);
        await first.handle.firstFrame;
        const recorded = createBuffer(2, 40, SAMPLE_RATE);
        recorded.getChannelData(0)[12] = 0.2;
        const finalizeCommitted = first.partial(recorded, frame, 'ring-overrun');

        await vi.waitFor(() => expect(finalizeCommitted).toHaveBeenCalledExactlyOnceWith('committed'));
        expect(readSlot('slot-a')?.layers).toHaveLength(2);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('computer fell behind'), 'warning');

        toggleRecord('slot-a');
        second.firstFrame.resolve(frame);
        await second.handle.firstFrame;
        command.execute.mockRejectedValueOnce(new Error('disk full'));
        const finalizePreserved = second.partial(recorded, frame, 'storage-write-failed');

        await vi.waitFor(() => expect(finalizePreserved).toHaveBeenCalledExactlyOnceWith('preserve-for-recovery'));
        expect(readSlot('slot-a')?.layers).toHaveLength(2);
        expect(scanRecoverableRecordings).toHaveBeenCalledWith(null, { silent: true });
        expect(notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('temporary overdub recording was kept for recovery'),
            'error'
        );
    });

    it('preserves overdub temp file for recovery when durability verification fails on a full disk', async () => {
        playBase();
        const overdubCapture = capture();
        injectDependencies(beginLoopStationOverdub, { startCapture: vi.fn(() => overdubCapture.handle) });
        const frame = { sampleZeroContextFrame: 24_008, sampleRate: SAMPLE_RATE };
        audio.ensureCachedAudioBuffersDurable.mockResolvedValueOnce({
            status: 'failed',
            failedIds: ['layer-2'],
        } as unknown as Awaited<ReturnType<typeof audio.ensureCachedAudioBuffersDurable>>);

        toggleRecord('slot-a');
        overdubCapture.firstFrame.resolve(frame);
        await overdubCapture.handle.firstFrame;
        const recorded = createBuffer(2, 40, SAMPLE_RATE);
        recorded.getChannelData(0)[12] = 0.2;
        const finalizePreserved = overdubCapture.partial(recorded, frame, 'storage-write-failed');

        await vi.waitFor(() => expect(finalizePreserved).toHaveBeenCalledExactlyOnceWith('preserve-for-recovery'));
        expect(scanRecoverableRecordings).toHaveBeenCalledWith(null, { silent: true });
        expect(notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('temporary overdub recording was kept for recovery'),
            'error'
        );
    });

    it('uses session mix latency rather than per-track playback delay for overdub preview and recovery', () => {
        const { live } = playBase();
        const overdubCapture = capture();
        const startCapture = vi.fn(() => overdubCapture.handle);
        injectDependencies(beginLoopStationOverdub, { startCapture });
        // Hardware (0.002 + 0.001) + mix (0.025) = 0.028 s, ignoring per-track 0.003 s.
        audio.getCompensationDelay.mockReturnValue(0.003);
        audio.getMixLatencySeconds.mockReturnValue(0.025);

        toggleRecord('slot-a');

        expect(live.openOverdubPreview).toHaveBeenCalledWith(
            expect.objectContaining({ playbackDelay: expect.closeTo(0.028, 9) })
        );
        expect(startCapture).toHaveBeenCalledWith(
            expect.objectContaining({
                recoveryMetadata: expect.objectContaining({ latencySeconds: expect.closeTo(0.028, 9) }),
            })
        );
    });
});
