import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { RECORDING_RING_CONTROL_BYTES, RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    resolveClipsWithComping,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    loadCrdtProject,
    persistCrdtProject,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState } from '#/modules/MIDI/stores';
import {
    playheadClockRef,
    playheadPositionRef,
    setGestureClockSource,
    tempoMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import {
    defaultTransportState,
    getTransportHandlers,
    getSchedulerTimingDiagnostics,
    projectPpqEndpoints,
    resolveTempoAtBeat,
    seekPlayhead,
    setPlayback,
    stopPlayback,
    toggleRecording,
} from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { stoppedEngineTransportPosition } from '../../../models/EngineTransportPosition';
import { readRecordingPublication } from '../../../models/RecordingRingProtocol';
import { WAV_HEADER_BYTES } from '../../../models/RecordingWavLimits';
import { audioBufferCache, clearRuntimeAudioBufferCache } from '../../../stores/audioBufferCache';
import { audioRecordingStore } from '../../../stores/audioRecordingStore';
import { importWorkletProcessor } from '../../../testing/importWorkletProcessor';
import { nativeLiveGraphSession } from '../../../useCases/livePlayback/nativeLiveGraphSessionState';
import { nativeRecordingCaptureClockState } from '../../../useCases/livePlayback/nativeRecordingCaptureClock';
import { type startNativeLiveGraphSession } from '../../../useCases/livePlayback/startNativeLiveGraphSession';
import { scheduleTrackClips } from '../../../useCases/offlineRender/scheduleTrackClips';
import { startAudioRecording } from '../recording';
import { activeSessions } from '../recordingSession';
import { stopAudioRecording } from '../stopAudioRecording';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillAudioEngineToken(audioEngine);
});

registerDeviceEnginePorts();

type Processor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
    process(inputs: Float32Array[][]): boolean;
};
type FinalizedRecordingWorkerMessage = {
    type: 'finalized';
    channelCount: 1;
    frameCount: number;
    sampleZeroContextFrame: number | null;
    sampleRate: number;
};
type MockMediaStream = {
    getTracks: () => { stop: () => void }[];
    getAudioTracks: () => { getSettings: () => { channelCount: number } }[];
};
type MockGetUserMedia = (constraints: MediaStreamConstraints) => Promise<MockMediaStream>;

const hardware = vi.hoisted(() => ({
    now: 50,
    latencySeconds: 0.1,
    outputDateAvailable: true,
    rollStarts: 0,
    rollGate: Promise.resolve(),
    buffer: null as AudioBuffer | null,
    recordingBackings: new Map<string, ArrayBuffer>(),
    sourceStarts: [] as { when: number; sourceSeconds: number; durationSeconds: number }[],
    sourceStops: [] as number[],
    schedulerWorker: null as {
        onmessage: ((event: { data: unknown }) => void) | null;
        generation: number;
        sequence: number;
    } | null,
}));
const context = {
    sampleRate: 48000,
    state: 'running' as const,
    get baseLatency() {
        return hardware.latencySeconds;
    },
    getOutputTimestamp: () => {
        if (!hardware.outputDateAvailable) {
            return { contextTime: 0, performanceTime: 0 };
        }
        return { contextTime: hardware.now, performanceTime: hardware.now * 1000 };
    },
    outputLatency: 0,
    get currentTime() {
        return hardware.now;
    },
    createGain: () => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
        gain: {
            value: 1,
            cancelScheduledValues: vi.fn(),
            cancelAndHoldAtTime: vi.fn(),
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
        },
    }),
    createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
    createBuffer: (numberOfChannels: number, length: number, sampleRate: number): AudioBuffer => {
        const pcm = new Float32Array(length);
        const buffer: AudioBuffer = {
            duration: length / sampleRate,
            length,
            sampleRate,
            numberOfChannels,
            getChannelData: () => pcm,
            copyFromChannel: (target, _channel, offset = 0) => target.set(pcm.subarray(offset, offset + target.length)),
            copyToChannel: (source, _channel, offset = 0) => pcm.set(source, offset),
        };
        hardware.buffer = buffer;
        return buffer;
    },
};
const audioEngine = {
    get context() {
        return context;
    },
    beginAudioPreviewIntent: () => ({
        signal: new AbortController().signal,
        isCurrent: () => true,
        release: vi.fn(),
    }),
    setTransportInfo: vi.fn(),
} as unknown as AudioEngine;
vi.mock('../../../useCases/scheduling/getCurrentTime', () => ({
    getCurrentTime: () => hardware.now,
}));
vi.mock('../../../useCases/engineAccess/ensureTrackStrip', () => ({
    ensureTrackStrip: () => ({ gainNode: {} }),
}));
vi.mock('../../../useCases/scheduling/createBufferSource', () => ({
    createBufferSource: () => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
        playbackRate: { value: 1 },
        start: (when: number, sourceSeconds: number, durationSeconds: number) => {
            hardware.sourceStarts.push({ when, sourceSeconds, durationSeconds });
        },
        stop: (when: number) => hardware.sourceStops.push(when),
    }),
}));
vi.mock('../../../useCases/engineAccess/resumeEngine', () => ({
    resumeEngine: () => Promise.resolve(),
}));
vi.mock('../../../useCases/livePlayback/nativeLiveGraphSessionOffered', () => ({
    nativeLiveGraphSessionOffered: () => true,
}));
vi.mock('../../../useCases/livePlayback/startNativeLiveGraphSession', () => ({
    startNativeLiveGraphSession: async (): Promise<Awaited<ReturnType<typeof startNativeLiveGraphSession>>> => {
        hardware.rollStarts++;
        await hardware.rollGate;
        return { outcome: 'started', runtimeRevision: 1, reports: [] };
    },
}));
vi.mock('../../../useCases/latencyCompensation/compensation/getCompensationDelay', () => ({
    getCompensationDelay: () => 0,
}));
vi.mock('../../../useCases/scheduling/stopAllScheduled', () => ({
    stopAllScheduled: vi.fn(),
}));
vi.mock('../../../useCases/engineAccess/refreshSidechainAlignment', () => ({
    refreshSidechainAlignment: vi.fn(),
}));
vi.mock('../../../useCases/adjustmentLayer/scheduleAdjustmentLayers', () => ({
    scheduleAdjustmentLayers: vi.fn(),
}));
vi.mock('../../../useCases/trackAudioControls/cancelTrackAutomationRamps', () => ({
    cancelTrackAutomationRamps: vi.fn(),
}));
vi.mock('../../../useCases/livePlayback/stopNativeLiveGraphSession', () => ({
    stopNativeLiveGraphSession: () => Promise.resolve(),
}));
vi.mock('../../../useCases/livePlayback/readNativeEnginePlayheadSeconds', () => ({
    readNativeEnginePlayheadSeconds: () => null,
}));
vi.mock('#/modules/Arrangement/useCases', async (original) => {
    const real = await original<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...real,
        projectTrackToLiveStrip: (): ReturnType<typeof real.projectTrackToLiveStrip> => ({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 0, projectRevision: 'recorder-placement-fixture' },
            runtimeRevision: 1,
        }),
    };
});
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/Automation/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Automation/useCases')>()),
    startAutomationRecording: vi.fn(),
    stopAutomationRecording: vi.fn(),
    applyModulation: vi.fn(),
    applyModulationToEngine: vi.fn(),
}));

const TRACK_ID = 'delayed-processor';
let processor: Processor;
let deferWorkletStop: ((deliver: () => void) => void) | undefined;
let processorConstructor: (new () => Processor) | undefined;
let worker: {
    onmessage: ((event: { data: unknown }) => void) | null;
    sab: SharedArrayBuffer | null;
    messages: string[];
    readFinalized: () => FinalizedRecordingWorkerMessage | null;
};
const pendingAnimationFrames = new Map<number, FrameRequestCallback>();
let nextAnimationFrame = 0;
type Project = { tracks: NonNullable<typeof trackStore.value>; takeLanes: NonNullable<typeof takeLaneStore.value> };
function publication(sab = worker.sab) {
    if (!sab) {
        throw new Error('Recorder did not initialize its worker ring');
    }
    const result = readRecordingPublication(new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS));
    if (result.status !== 'stable') {
        throw new Error('Processor did not publish a stable capture');
    }
    return result;
}
function expectProjection() {
    flushAutomergeStorageWrites();
    expect(getCrdtDoc<Project>('root')!.tracks.tracks).toEqual(trackStore.value!.tracks);
    expect(getCrdtDoc<Project>('root')!.takeLanes.lanes).toEqual(takeLaneStore.value!.lanes);
}

async function schedulerTick(seconds: number): Promise<void> {
    hardware.now = seconds;
    const scheduler = hardware.schedulerWorker;
    if (!scheduler?.onmessage) {
        throw new Error('Playback did not open its scheduler worker');
    }
    const received = performance.timeOrigin + performance.now();
    const settled = getSchedulerTimingDiagnostics().ticksSettled;
    scheduler.onmessage({
        data: {
            type: 'tick',
            generation: scheduler.generation,
            sequence: ++scheduler.sequence,
            scheduledAtMs: received - 2,
            sentAtMs: received,
        },
    });
    await vi.waitFor(() => expect(getSchedulerTimingDiagnostics().ticksSettled).toBe(settled + 1), { interval: 1 });
}

type Clip = Project['tracks']['tracks'][number]['clips'][number];

async function expectReopenedOfflineRecording(clip: Clip, validPcm: Float32Array): Promise<void> {
    const bufferId = clip.audioBufferId!;
    // Use the production main-thread serialization fallback in this fixture.
    vi.stubGlobal('Worker', undefined);
    fillCrdtDocumentRegisteredPorts();
    sessionUndoWitnessStampPort.setProvider(stampSessionUndoWitness);
    const durability = await audioBufferCache.ensureDurable([bufferId]);
    if (durability.status !== 'durable') {
        throw new Error(`The recording PCM did not persist (${durability.status})`);
    }
    try {
        flushAutomergeStorageWrites();
        await persistCrdtProject();
    } finally {
        durability.release();
    }

    await stopPlayback();
    clearRuntimeAudioBufferCache();
    removeCrdtDoc('root');
    expect(audioBufferCache.get(bufferId)).toBeUndefined();
    expect(getCrdtDoc('root')).toBeUndefined();
    expect(await loadCrdtProject()).toBe(true);
    registerProjectSlotProjections();
    projectCrdtToStores({ resetProjections: true });
    const track = trackStore.value?.tracks.find(({ id }) => id === TRACK_ID);
    const reopenedClip = track?.clips[0];
    expect(reopenedClip).toEqual(clip);
    if (!track || !reopenedClip) {
        throw new Error('Reopening did not restore the recorded track');
    }
    expect(reopenedClip.endBeat - reopenedClip.startBeat).toBeCloseTo(1, 10);
    expect(await audioBufferCache.restoreFromIdb({ context, ids: [bufferId] })).toBe(1);
    expect(audioBufferCache.get(bufferId)?.getChannelData(0)).toEqual(validPcm);

    const carrier = new Float32Array(context.sampleRate / 2);
    const starts: { when: number; offset: number; frames: number }[] = [];
    const offlineCtx = {
        sampleRate: context.sampleRate,
        currentTime: 0,
        createGain: context.createGain,
        createBufferSource: () => {
            const source = {
                buffer: null as AudioBuffer | null,
                connect: vi.fn(),
                playbackRate: { value: 1 },
                start: (when: number, offset: number, duration: number) => {
                    const destinationFrame = Math.round(when * context.sampleRate);
                    const sourceFrame = Math.round(offset * context.sampleRate);
                    const frames = Math.round(duration * context.sampleRate);
                    starts.push({ when: destinationFrame, offset: sourceFrame, frames });
                    if (!source.buffer) {
                        throw new Error('Offline source started without its reopened PCM');
                    }
                    const pcm = source.buffer.getChannelData(0);
                    carrier.set(pcm.subarray(sourceFrame, sourceFrame + frames), destinationFrame);
                },
            };
            return source;
        },
    } as unknown as OfflineAudioContext;
    await scheduleTrackClips({
        offlineCtx,
        track,
        midi: defaultMidiStoreState,
        trackInputNode: offlineCtx.createGain(),
        trackGainNode: offlineCtx.createGain(),
        trackPanNode: {} as StereoPannerNode,
        destination: offlineCtx.createGain(),
        durationSeconds: carrier.length / context.sampleRate,
        regionEndSeconds: carrier.length / context.sampleRate,
        defaultTempo: 120,
        changes: [],
        regionStartBeat: reopenedClip.startBeat,
        deviceEntriesByTrack: new Map([[track.id, []]]),
        includeAutomation: false,
        projections: {
            projectPpqEndpoints,
            resolveTempoAtBeat,
            projectMidiEvents: () => [],
            processYeastMidi: null,
            selectMidiEventProbability: () => true,
            projectChordPitch: ({ pitch }) => pitch,
            evaluateAutomationValue: null,
        },
    });
    expect(starts).toEqual([{ when: 0, offset: 0, frames: validPcm.length }]);
    const expectedCarrier = new Float32Array(carrier.length);
    expectedCarrier.set(validPcm);
    expect(carrier).toEqual(expectedCarrier);
}

describe('real recorder first-frame capture placement', () => {
    let storage: ReturnType<typeof installTransactionalIndexedDb> | undefined;
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');

    afterAll(async () => {
        if (storage) {
            await storage.dispose();
            if (originalLocks) {
                Object.defineProperty(navigator, 'locks', originalLocks);
            } else {
                Reflect.deleteProperty(navigator, 'locks');
            }
        }
    });
    beforeEach(async () => {
        vi.mocked(notifyUser).mockClear();
        deferWorkletStop = undefined;
        pendingAnimationFrames.clear();
        nextAnimationFrame = 0;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            const id = ++nextAnimationFrame;
            pendingAnimationFrames.set(id, callback);
            return id;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => pendingAnimationFrames.delete(id));
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('real recorder first-frame capture placement');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus(createEventBus());
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        transportStore.set({
            ...defaultTransportState,
            tempo: 120,
            playheadPosition: 10,
            loopStart: 8,
            loopEnd: 12,
            isLooping: false,
        });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        await executeAppAction(
            { type: 'addTrack', payload: { id: TRACK_ID, kind: 'audio', name: 'Delayed processor' } },
            { skipUndo: true }
        );
        await executeAppAction({ type: 'armTrack', payload: { trackId: TRACK_ID, armed: true } }, { skipUndo: true });
        hardware.now = 50;
        hardware.latencySeconds = 0.1;
        hardware.outputDateAvailable = true;
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.captureAdmissions = [];
        nativeRecordingCaptureClockState.reset();
        hardware.rollStarts = 0;
        hardware.buffer = null;
        hardware.recordingBackings.clear();
        hardware.sourceStarts = [];
        hardware.sourceStops = [];
        hardware.schedulerWorker = null;
        setGestureClockSource({ getAudioTimeSeconds: () => hardware.now, readNativeCursorBeats: () => null });
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: {
                getUserMedia: vi.fn().mockResolvedValue({
                    getTracks: () => [{ stop: vi.fn() }],
                    getAudioTracks: () => [{ getSettings: () => ({ channelCount: 1 }) }],
                }),
            },
        });
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: {
                getDirectory: async () => ({
                    getFileHandle: async (name: string) => ({
                        getFile: async () => {
                            const backing = hardware.recordingBackings.get(name);
                            if (!backing) {
                                throw new Error(`No processor PCM backing for ${name}`);
                            }
                            return {
                                size: backing.byteLength,
                                slice: (start: number, end: number) => ({
                                    arrayBuffer: async () => backing.slice(start, end),
                                }),
                            };
                        },
                    }),
                    removeEntry: async (name: string) => hardware.recordingBackings.delete(name),
                }),
            },
        });
        vi.stubGlobal(
            'AudioWorkletProcessor',
            class {
                port = { onmessage: null, postMessage: vi.fn() };
            }
        );
        vi.stubGlobal('registerProcessor', (_name: string, Constructor: new () => Processor) => {
            processorConstructor = Constructor;
        });
        vi.stubGlobal('currentFrame', 0);
        await importWorkletProcessor('recording-processor');
        if (!processorConstructor) {
            throw new Error('Recording processor was not registered');
        }
        processor = new processorConstructor();
        vi.stubGlobal(
            'AudioWorkletNode',
            class {
                private readonly ownedProcessor = new processorConstructor!();
                port = {
                    onmessage: null as ((event: { data: unknown }) => void) | null,
                    postMessage: (data: { type: string }) => {
                        const deliver = () => this.ownedProcessor.port.onmessage?.({ data });
                        if (data.type === 'stop' && deferWorkletStop) {
                            deferWorkletStop(deliver);
                            return;
                        }
                        deliver();
                    },
                };
                connect = vi.fn();
                disconnect = vi.fn();
                constructor() {
                    processor = this.ownedProcessor;
                    this.ownedProcessor.port.postMessage = (data) => this.port.onmessage?.({ data });
                }
            }
        );
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                sab: SharedArrayBuffer | null = null;
                tempFile: string | null = null;
                messages: string[] = [];
                finalized: FinalizedRecordingWorkerMessage | null = null;
                generation = 0;
                sequence = 0;
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
                postMessage(data: { type: string; sab?: SharedArrayBuffer; generation?: number; tempFile?: string }) {
                    this.messages.push(data.type);
                    if (data.type === 'start' && data.generation !== undefined) {
                        this.generation = data.generation;
                        hardware.schedulerWorker = this;
                    }
                    if (data.type === 'init' && data.sab) {
                        this.sab = data.sab;
                        this.tempFile = data.tempFile ?? null;
                        worker = {
                            onmessage: this.onmessage,
                            sab: this.sab,
                            messages: this.messages,
                            readFinalized: () => this.finalized,
                        };
                    }
                    if (data.type === 'stop' && this.sab && this.tempFile) {
                        const captured = publication(this.sab);
                        const pcm = new Float32Array(this.sab, RECORDING_RING_CONTROL_BYTES, captured.sampleCount);
                        const wav = new ArrayBuffer(WAV_HEADER_BYTES + pcm.byteLength);
                        const headerView = new DataView(wav, 0, WAV_HEADER_BYTES);
                        const frameBytes = Float32Array.BYTES_PER_ELEMENT;
                        headerView.setUint32(0, 0x52494646, false); // "RIFF"
                        headerView.setUint32(4, WAV_HEADER_BYTES - 8 + pcm.byteLength, true);
                        headerView.setUint32(8, 0x57415645, false); // "WAVE"
                        headerView.setUint32(12, 0x666d7420, false); // "fmt "
                        headerView.setUint32(16, 18, true);
                        headerView.setUint16(20, 3, true); // IEEE float
                        headerView.setUint16(22, 1, true);
                        headerView.setUint32(24, context.sampleRate, true);
                        headerView.setUint32(28, context.sampleRate * frameBytes, true);
                        headerView.setUint16(32, frameBytes, true);
                        headerView.setUint16(34, 32, true);
                        headerView.setUint16(36, 0, true); // cbSize
                        headerView.setUint32(38, 0x66616374, false); // "fact"
                        headerView.setUint32(42, 4, true);
                        headerView.setUint32(46, captured.sampleCount, true);
                        headerView.setUint32(50, 0x64617461, false); // "data"
                        headerView.setUint32(54, pcm.byteLength, true);
                        new Uint8Array(wav, WAV_HEADER_BYTES).set(
                            new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
                        );
                        hardware.recordingBackings.set(this.tempFile, wav);
                        this.finalized = {
                            type: 'finalized',
                            channelCount: 1,
                            frameCount: captured.sampleCount,
                            sampleZeroContextFrame: captured.sampleZeroContextFrame,
                            sampleRate: context.sampleRate,
                        };
                        this.onmessage?.({ data: this.finalized });
                    }
                }
            }
        );
    });
    afterEach(async () => {
        await stopPlayback();
        expect(activeSessions.size).toBe(0);
        clearUndoHistory();
        clearHandlerRegistry();
        resetActionReplayAuthority();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        nativeLiveGraphSession.audibleCarrier = false;
        nativeRecordingCaptureClockState.reset();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([120, 60])(
        'retains first PCM while another independently keyed input waits across the loop seam and finishes at %s BPM',
        async (tempo) => {
            const secondId = 'waiting-input';
            await executeAppAction(
                { type: 'addTrack', payload: { id: secondId, kind: 'audio', name: 'Waiting input' } },
                { skipUndo: true }
            );
            for (const [trackId, inputId] of [
                [TRACK_ID, 'input-a'],
                [secondId, 'input-b'],
            ]) {
                await executeAppAction(
                    { type: 'armTrack', payload: { trackId: trackId!, armed: true } },
                    { skipUndo: true }
                );
                await executeAppAction(
                    { type: 'setTrackInput', payload: { trackId: trackId!, inputId: inputId! } },
                    { skipUndo: true }
                );
            }
            let admitSecond!: (stream: MockMediaStream) => void;
            const stream: MockMediaStream = {
                getTracks: () => [{ stop: vi.fn() }],
                getAudioTracks: () => [{ getSettings: () => ({ channelCount: 1 }) }],
            };
            const getUserMedia = vi.fn<MockGetUserMedia>();
            Object.defineProperty(navigator, 'mediaDevices', {
                configurable: true,
                value: { getUserMedia },
            });
            getUserMedia.mockImplementation(async (constraints) => {
                const audio = constraints?.audio;
                if (
                    typeof audio === 'object' &&
                    typeof audio.deviceId === 'object' &&
                    'exact' in audio.deviceId &&
                    audio.deviceId.exact === 'input-b'
                ) {
                    return new Promise<MockMediaStream>((resolve) => {
                        admitSecond = resolve;
                    });
                }
                return stream;
            });
            hardware.rollGate = Promise.resolve();
            hardware.now = 50.1;
            transportStore.set({ ...transportStore.value!, playheadPosition: 11.8, isLooping: true });
            setPlayback(true);
            await vi.waitFor(() => expect(playheadClockRef.beat).toBe(11.8), { interval: 1 });
            expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.2, 10);
            toggleRecording();
            await vi.waitFor(() => expect(activeSessions.has(TRACK_ID)).toBe(true), { interval: 1 });
            expect(activeRecordingRef.current).toEqual([]);
            worker.onmessage?.({ data: { type: 'ready' } });
            hardware.now = 50.25;
            const zeroFrame = Math.round(hardware.now * context.sampleRate);
            for (let offset = 0; offset < 9600; offset += 128) {
                hardware.now = (zeroFrame + offset) / context.sampleRate;
                vi.stubGlobal('currentFrame', zeroFrame + offset);
                processor.process([[Float32Array.from({ length: 128 }, (_value, index) => offset + index)]]);
                if (offset % 1024 === 0) {
                    await schedulerTick(hardware.now);
                }
            }
            expect(publication().sampleZeroContextFrame).toBe(2412000);
            for (const seconds of [50.45, 50.6, 50.8, 51, 51.2]) {
                await schedulerTick(seconds);
            }
            if (tempo !== 120) {
                hardware.now = 51.21;
                await executeAppAction({ type: 'setTempo', payload: { bpm: tempo } }, { skipUndo: true });
                await schedulerTick(51.22);
            }
            admitSecond(stream);
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(2), { interval: 1 });
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
                'Browser recording in Arrangement captures one input channel per audio track.',
                'info'
            );
            expect('sourdaw' in window).toBe(false);
            expect(getUserMedia).toHaveBeenCalledWith(
                expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: 'input-a' } }) })
            );
            expect(getUserMedia).toHaveBeenCalledWith(
                expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: 'input-b' } }) })
            );
            hardware.now = 51.4;
            await stopPlayback();
            const clips = structuredClone(trackStore.value!.tracks[0]!.clips);
            const lanes = structuredClone(takeLaneStore.value!.lanes);
            expect(clips).toHaveLength(1);
            expect(((clips[0]!.startBeat - (clips[0]!.audioOffsetBeats ?? 0)) * 60) / tempo).toBeCloseTo(5.85, 10);
            expect(trackStore.value!.tracks[1]!.clips).toEqual([]);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjection();
            await undo();
            expect(trackStore.value!.tracks.every((track) => track.clips.length === 0)).toBe(true);
            expect(takeLaneStore.value!.lanes).toEqual([]);
            expectProjection();
            await redo();
            expect(trackStore.value!.tracks[0]!.clips).toEqual(clips);
            expect(takeLaneStore.value!.lanes).toEqual(lanes);
            expectProjection();
        }
    );

    it.each([
        { route: 'starts playback', tempo: 120, startBeat: 10.2, endBeat: 11.2, originBeat: 10.2, pcmEndBeat: 10.6 },
        { route: 'joins playback', tempo: 120, startBeat: 10.2, endBeat: 11.2, originBeat: 10.2, pcmEndBeat: 10.6 },
        {
            route: 'joins playback after a loop wrap',
            tempo: 120,
            startBeat: 8,
            endBeat: 12,
            originBeat: 8,
            pcmEndBeat: 8.4,
        },
        {
            route: 'joins playback before a loop wrap',
            tempo: 120,
            startBeat: 8,
            endBeat: 12,
            originBeat: 11.7,
            pcmEndBeat: 12.1,
        },
        {
            route: 'joins playback before a loop wrap with an empty final lap',
            tempo: 120,
            startBeat: 8,
            endBeat: 12,
            originBeat: 11.7,
            pcmEndBeat: 12,
        },
        {
            route: 'joins playback through a tempo edit',
            tempo: 60,
            startBeat: 5.1,
            endBeat: 6.1,
            originBeat: 5.1,
            pcmEndBeat: 5.3,
        },
    ])(
        'places PCM from the first nonempty processor frame when Record $route, with one undoable commit',
        async ({ route, tempo, startBeat, endBeat, originBeat, pcmEndBeat }) => {
            let roll!: () => void;
            hardware.rollGate = new Promise<void>((resolve) => {
                roll = resolve;
            });
            const wrapsBeforeInput = route === 'joins playback after a loop wrap';
            const wrapsAfterInput = route.startsWith('joins playback before a loop wrap');
            const emptyFinalLap = route.endsWith('with an empty final lap');
            const capturedFrames = emptyFinalLap ? 7200 : 9600;
            const loops = wrapsBeforeInput || wrapsAfterInput;
            if (loops) {
                hardware.now = 50.1;
                transportStore.set({ ...transportStore.value!, playheadPosition: 11.8, isLooping: true });
                roll();
                setPlayback(true);
                await vi.waitFor(() => expect(playheadClockRef.beat).toBe(11.8), { interval: 1 });
            } else if (route !== 'starts playback') {
                hardware.now = 50.2;
                transportStore.set({ ...transportStore.value!, isPlaying: true });
                playheadPositionRef.current = 10;
                playheadClockRef.beat = 10;
                playheadClockRef.audioTimeSeconds = 50.2;
            }
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            const provisionalTakeId = takeLaneStore.value!.lanes[0]!.takes[0]!.id;
            // Existing successful admission allows a roll request before worker
            // readiness or first input. This test repairs placement, not admission.
            expect(activeRecordingRef.current).toHaveLength(1);
            expect(activeSessions.get(TRACK_ID)?.status).toBe('starting');
            expect(worker.messages).toEqual(['init']);
            expect(publication()).toMatchObject({ sampleCount: 0, sampleZeroContextFrame: null });
            expect(audioRecordingStore.value?.isRecording).toBe(false);
            if (route === 'starts playback') {
                await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
                hardware.now = 50.1;
                roll();
            } else {
                expect(hardware.rollStarts).toBe(loops ? 1 : 0);
            }
            await vi.waitFor(() => expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.2, 10), { interval: 1 });
            expect(playheadClockRef.beat).toBe(loops ? 11.8 : 10);
            processor.process([[new Float32Array(128)]]);
            expect(publication().sampleCount).toBe(0);
            worker.onmessage?.({ data: { type: 'ready' } });
            expect(worker.messages).toEqual(['init', 'start']);
            expect(audioRecordingStore.value?.isRecording).toBe(true);
            if (tempo === 60) {
                // The capture keeps its admitted song/context pair while the
                // current map changes before the first nonempty input block.
                await executeAppAction({ type: 'setTempo', payload: { bpm: tempo } }, { skipUndo: true });
            }
            processor.process([[]]);
            expect(publication().sampleZeroContextFrame).toBeNull();
            const captureInput = (seconds: number): void => {
                hardware.now = seconds;
                const firstFrame = Math.round(seconds * context.sampleRate);
                for (let offset = 0; offset < capturedFrames; offset += 128) {
                    vi.stubGlobal('currentFrame', firstFrame + offset);
                    processor.process([
                        [
                            Float32Array.from(
                                { length: Math.min(128, capturedFrames - offset) },
                                (_value, index) => offset + index
                            ),
                        ],
                    ]);
                }
            };
            const firstFrame = Math.round((wrapsAfterInput ? 50.25 : 50.4) * context.sampleRate);
            if (wrapsAfterInput) {
                captureInput(50.25);
            }
            // The actual processor, not readiness/callback time, publishes sample zero.
            if (loops) {
                for (const seconds of [50.25, 50.3, 50.35, 50.4, 50.45, 50.5, 50.55, 50.6]) {
                    if (emptyFinalLap && seconds === 50.35) {
                        const previousChanges = tempoMapStore.value!.changes;
                        const callbacks = [...pendingAnimationFrames.values()];
                        pendingAnimationFrames.clear();
                        expect(callbacks.length).toBeGreaterThan(0);
                        for (const callback of callbacks) {
                            callback(performance.now());
                        }
                        expect(tempoMapStore.value!.changes).toEqual(previousChanges);
                        expect(tempoMapStore.value!.changes).not.toBe(previousChanges);
                    }
                    await schedulerTick(seconds);
                    expect(playheadClockRef.audioTimeSeconds).toBe(seconds);
                }
                expect(playheadClockRef.beat).toBeCloseTo(8.6, 10);
            } else {
                hardware.now = 50.4;
            }
            if (!wrapsAfterInput) {
                captureInput(50.4);
            }
            expect(publication()).toMatchObject({ sampleCount: capturedFrames, sampleZeroContextFrame: firstFrame });
            hardware.now = 50.6;
            await stopPlayback();
            const clips = trackStore.value!.tracks[0]!.clips;
            expect(clips).toHaveLength(1);
            expect(clips[0]!.startBeat).toBeCloseTo(startBeat, 10);
            // The existing #4994 carrier minimum survives; no PCM is fabricated
            // beyond the measured producer extent.
            expect(clips[0]!.endBeat).toBeCloseTo(endBeat, 10);
            const media = audioBufferCache.get(clips[0]!.audioBufferId!);
            expect(media?.duration).toBe(capturedFrames / context.sampleRate);
            expect(media?.length).toBe(capturedFrames);
            const placedOrigin = clips[0]!.startBeat - (clips[0]!.audioOffsetBeats ?? 0);
            expect(placedOrigin).toBeCloseTo(originBeat, 10);
            expect(placedOrigin + (media!.duration * tempo) / 60).toBeCloseTo(pcmEndBeat, 10);
            expect(media?.getChannelData(0)[capturedFrames - 1]).toBe(capturedFrames - 1);
            expect(media?.getChannelData(0)[capturedFrames]).toBeUndefined();
            expect(media?.getChannelData(0)[0]).toBe(0);
            const clickBeat = placedOrigin + (0.1 * tempo) / 60;
            const clickFrame = Math.round(((clickBeat - placedOrigin) * 60 * context.sampleRate) / tempo);
            expect(clickFrame).toBe(4800);
            expect(media?.getChannelData(0)[clickFrame]).toBe(4800);
            if (wrapsAfterInput && !emptyFinalLap) {
                const takes = takeLaneStore.value!.lanes[0]!.takes;
                expect(takes).toHaveLength(2);
                expect(takes.every((take) => take.sourceOffsetBeats !== undefined)).toBe(true);
            }
            expectProjection();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const committedClips = structuredClone(clips);
            const committedLanes = structuredClone(takeLaneStore.value!.lanes);
            await undo();
            expect(trackStore.value!.tracks[0]!.clips).toEqual([]);
            expect(takeLaneStore.value!.lanes).toEqual([]);
            expectProjection();
            await redo();
            expect(trackStore.value!.tracks[0]!.clips).toEqual(committedClips);
            expect(takeLaneStore.value!.lanes).toEqual(committedLanes);
            expectProjection();
            if (wrapsAfterInput) {
                expect(clips[0]!.audioOffsetBeats).toBeCloseTo(-3.7, 10);
                const capturedPass = takeLaneStore.value!.lanes[0]!.takes.find((take) => take.sourceOffsetBeats === 0)!;
                expect(capturedPass.startBeat).toBeCloseTo(11.8, 10);
                expect(capturedPass.passAnchorSeconds).toBeCloseTo(0.05, 10);
                expect(capturedPass.passDepthSeconds).toBeCloseTo(0.05, 10);
                const finalPass = takeLaneStore.value!.lanes[0]!.takes.find(
                    (take) => take.sourceOffsetBeats !== undefined && take.sourceOffsetBeats > 0
                );
                const selections = [
                    { take: capturedPass, sourceSeconds: 0.05, durationSeconds: 0.1, firstFrame: 2400 },
                ];
                if (!emptyFinalLap) {
                    expect(finalPass).toBeDefined();
                    expect(finalPass!.id).toBe(provisionalTakeId);
                    expect(finalPass!.name).toBe('Take 1');
                    expect(finalPass!.startBeat).toBe(8);
                    expect(finalPass!.endBeat).toBeCloseTo(8.1, 10);
                    expect(finalPass!.sourceOffsetBeats).toBeCloseTo(0.2, 10);
                    expect(finalPass!.passAnchorSeconds).toBeCloseTo(-1.85, 10);
                    expect(finalPass!.passDepthSeconds).toBeCloseTo(0.15, 10);
                    selections.push({ take: finalPass!, sourceSeconds: 0.15, durationSeconds: 0.05, firstFrame: 7200 });
                }
                for (const selection of selections) {
                    await executeAppAction(
                        {
                            type: 'setCompRegion',
                            payload: {
                                trackId: TRACK_ID,
                                takeId: selection.take.id,
                                startBeat: selection.take.startBeat,
                                endBeat: selection.take.endBeat,
                            },
                        },
                        { skipUndo: true }
                    );
                    const resolved = resolveClipsWithComping(TRACK_ID, trackStore.value!.tracks[0]!.clips);
                    const fragment = resolved.find((clip) => clip.startBeat === selection.take.startBeat)!;
                    expect((fragment.audioOffsetBeats ?? 0) / 2).toBeCloseTo(selection.sourceSeconds, 10);
                    await seekPlayhead(selection.take.startBeat);
                    await vi.waitFor(() =>
                        expect(transportStore.value!.playheadPosition).toBe(selection.take.startBeat)
                    );
                    hardware.sourceStarts = [];
                    setPlayback(true);
                    await vi.waitFor(() => expect(playheadClockRef.beat).toBe(selection.take.startBeat));
                    const playbackStart = hardware.now + 0.1;
                    await schedulerTick(playbackStart);
                    // The map is flat, so the pass under test runs from the
                    // take start to the loop seam at `tempo`.
                    expect(tempoMapStore.value!.changes).toEqual([]);
                    const { loopStart, loopEnd } = transportStore.value!;
                    const seamInstant = playbackStart + ((loopEnd - selection.take.startBeat) * 60) / tempo;
                    const loopSeconds = ((loopEnd - loopStart) * 60) / tempo;
                    const fragmentStarts = hardware.sourceStarts.filter(
                        (source) => Math.abs(source.sourceSeconds - selection.sourceSeconds) < 1e-9
                    );
                    const inPass = fragmentStarts.filter(
                        (source) => source.when >= playbackStart - 1e-9 && source.when < seamInstant - 1e-9
                    );
                    expect(inPass).toHaveLength(1);
                    const started = inPass[0]!;
                    expect(started.when).toBeCloseTo(playbackStart, 10);
                    // The seam window pre-schedules the next pass's first comp
                    // boundary with the part before it, so the fragment may also
                    // start in later passes, each exactly whole loops later.
                    const laterPasses = fragmentStarts
                        .filter((source) => source !== started)
                        .map((later) => {
                            const passes = Math.round((later.when - started.when) / loopSeconds);
                            expect(passes).toBeGreaterThanOrEqual(1);
                            expect(later.when - started.when).toBeCloseTo(passes * loopSeconds, 10);
                            expect(later.durationSeconds).toBeCloseTo(selection.durationSeconds, 10);
                            return passes;
                        });
                    expect(new Set(laterPasses).size).toBe(laterPasses.length);
                    expect(started.durationSeconds).toBeCloseTo(selection.durationSeconds, 10);
                    expect(media!.getChannelData(0)[Math.round(started.sourceSeconds * 48000)]).toBe(
                        selection.firstFrame
                    );
                    expect(
                        media!.getChannelData(0)[
                            Math.round((started.sourceSeconds + started.durationSeconds) * 48000) - 1
                        ]
                    ).toBe(selection.firstFrame + Math.round(selection.durationSeconds * 48000) - 1);
                    const previousStopCount = hardware.sourceStops.length;
                    await stopPlayback();
                    expect(hardware.sourceStops.slice(previousStopCount)).toContain(hardware.now);
                }
                if (emptyFinalLap) {
                    expect(finalPass).toBeUndefined();
                    const takes = takeLaneStore.value!.lanes[0]!.takes;
                    expect(takes).toHaveLength(1);
                    expect(takes[0]!.id).toBe(capturedPass.id);
                    expect(takes[0]!.id).not.toBe(provisionalTakeId);
                }
            }
        }
    );

    it.each([
        { input: 'continuous input', silentQuantum: false, nonzeroFrames: 6000 },
        { input: 'one empty input quantum', silentQuantum: true, nonzeroFrames: 5872 },
    ])(
        'keeps delayed post-Stop PCM out of a short arrangement recording with $input through reopen and export',
        async ({ silentQuantum, nonzeroFrames }) => {
            if (!storage) {
                storage = installTransactionalIndexedDb();
                Object.defineProperty(navigator, 'locks', {
                    configurable: true,
                    value: createControlledLockManager().locks,
                });
            }
            const sampleZero = 2400000;
            const stopFrames = 6000;
            const finalizedFrames = 54000;
            const beforeStop = 0.25;
            const afterStop = -0.5;
            hardware.rollGate = Promise.resolve();
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            await vi.waitFor(() => expect(transportStore.value?.isPlaying).toBe(true), { interval: 1 });
            expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
            const session = activeSessions.get(TRACK_ID);
            if (!session?.tempFile) {
                throw new Error('The arrangement recorder did not open an owned PCM backing');
            }
            const { tempFile } = session;
            worker.onmessage?.({ data: { type: 'ready' } });
            expect(worker.messages).toEqual(['init', 'start']);

            let renderedFrames = 0;
            let correctedPublication: ReturnType<typeof publication> | undefined;
            const renderThrough = (endFrame: number): void => {
                while (renderedFrames < endFrame) {
                    const blockLength = Math.min(128, endFrame - renderedFrames);
                    // The Stop-straddling call sees the preceding quantum's label.
                    const observedFrame = renderedFrames === 5888 ? 5760 : renderedFrames;
                    vi.stubGlobal('currentFrame', sampleZero + observedFrame);
                    if (silentQuantum && renderedFrames === 128) {
                        processor.process([[]]);
                    } else {
                        processor.process([
                            [
                                Float32Array.from({ length: blockLength }, (_, index) =>
                                    renderedFrames + index < stopFrames ? beforeStop : afterStop
                                ),
                            ],
                        ]);
                    }
                    if (renderedFrames === 5888) {
                        correctedPublication = publication();
                    }
                    renderedFrames += blockLength;
                }
            };
            renderThrough(5888);
            expect(publication()).toMatchObject({
                sampleCount: 5888,
                correctedQuanta: 0,
                sampleZeroContextFrame: sampleZero,
            });

            const hold = vi.fn<(deliver: () => void) => void>();
            deferWorkletStop = hold;
            hardware.now = 50.125;
            const stopped = stopPlayback();
            try {
                expect(transportStore.value?.isPlaying).toBe(false);
                expect(hold).toHaveBeenCalledOnce();
                // The Stop gesture falls inside the next render quantum.
                renderThrough(finalizedFrames);
                expect(correctedPublication).toMatchObject({ sampleCount: 6016, correctedQuanta: 1 });
                expect(publication()).toMatchObject({
                    sampleCount: finalizedFrames,
                    sampleZeroContextFrame: sampleZero,
                    correctedQuanta: 1,
                });
                expect(worker.messages).toEqual(['init', 'start']);
                expect(worker.readFinalized()).toBeNull();
                expect(hardware.recordingBackings.has(tempFile)).toBe(false);
            } finally {
                hold.mock.calls[0]?.[0]();
            }
            expect(worker.messages).toEqual(['init', 'start', 'stop']);
            expect(session.producerStopFrameCount).toBe(finalizedFrames);
            expect(worker.readFinalized()).toEqual({
                type: 'finalized',
                channelCount: 1,
                frameCount: finalizedFrames,
                sampleZeroContextFrame: sampleZero,
                sampleRate: context.sampleRate,
            });
            const backing = hardware.recordingBackings.get(tempFile);
            if (!backing) {
                throw new Error('The recording worker stand-in did not finalize the processor PCM');
            }
            const rawPcm = new Float32Array(backing.slice(WAV_HEADER_BYTES));
            const validPcm = new Float32Array(stopFrames).fill(beforeStop);
            if (silentQuantum) {
                validPcm.fill(0, 128, 256);
            }
            expect(rawPcm.length).toBe(finalizedFrames);
            expect(rawPcm.subarray(0, stopFrames)).toEqual(validPcm);
            expect(rawPcm.subarray(stopFrames).every((sample) => sample === afterStop)).toBe(true);
            await stopped;

            const clips = trackStore.value!.tracks[0]!.clips;
            expect(clips).toHaveLength(1);
            const clip = clips[0]!;
            expect(clip.endBeat - clip.startBeat).toBeCloseTo(1, 10);
            const retained = audioBufferCache.get(clip.audioBufferId!);
            if (!retained) {
                throw new Error('The committed recording did not retain a source buffer');
            }

            hardware.now = (sampleZero + finalizedFrames) / context.sampleRate;
            await seekPlayhead(clip.startBeat);
            await vi.waitFor(() => expect(transportStore.value?.playheadPosition).toBe(clip.startBeat));
            setPlayback(true);
            await vi.waitFor(() => expect(playheadClockRef.beat).toBe(clip.startBeat));
            await schedulerTick(hardware.now);

            const scheduledRanges = hardware.sourceStarts.map(({ sourceSeconds, durationSeconds }) => [
                Math.round(sourceSeconds * context.sampleRate),
                Math.round((sourceSeconds + durationSeconds) * context.sampleRate),
            ]);
            expect({
                scheduledRanges,
                retainedFrames: retained.length,
                finalizedFrames: rawPcm.length,
                nonzeroFrames: retained.getChannelData(0).filter((sample) => sample === beforeStop).length,
            }).toEqual({
                scheduledRanges: [[0, stopFrames]],
                retainedFrames: stopFrames,
                finalizedFrames,
                nonzeroFrames,
            });
            expect(retained.getChannelData(0)).toEqual(validPcm);
            await expectReopenedOfflineRecording(clip, validPcm);
        }
    );

    it('retains real producer PCM through the admitted automatic punch out', async () => {
        hardware.latencySeconds = 0;
        transportStore.set({
            ...transportStore.value!,
            playheadPosition: 8,
            isLooping: true,
        });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.95 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        setPlayback(true);
        await vi.waitFor(() => expect(playheadClockRef.beat).toBe(8), { interval: 1 });
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.1, 10);
        for (let step = 1; step <= 20; step++) {
            await schedulerTick(50.1 + step / 20);
        }
        await vi.waitFor(() => expect(activeSessions.get(TRACK_ID)?.status).toBe('starting'), { interval: 1 });
        worker.onmessage?.({ data: { type: 'ready' } });
        const zeroFrame = Math.round(51.1 * context.sampleRate);
        let renderedFrames = 0;
        for (let step = 1; step <= 21; step++) {
            const tickTime = 51.1 + step / 20;
            const targetFrames = Math.floor((tickTime * context.sampleRate - zeroFrame) / 128) * 128;
            while (renderedFrames < targetFrames) {
                hardware.now = (zeroFrame + renderedFrames) / context.sampleRate;
                vi.stubGlobal('currentFrame', zeroFrame + renderedFrames);
                processor.process([[Float32Array.from({ length: 128 }, (_value, index) => renderedFrames + index)]]);
                renderedFrames += 128;
            }
            await schedulerTick(tickTime);
        }
        await vi.waitFor(() => expect(hardware.buffer).not.toBeNull(), { interval: 1 });
        const [clip] = trackStore.value!.tracks[0]!.clips;
        if (!clip?.audioBufferId || !hardware.buffer) {
            throw new Error('The automatic punch did not retain its producer buffer');
        }
        const retained = audioBufferCache.get(clip.audioBufferId);
        expect(retained).toBe(hardware.buffer);
        expect(retained!.length).toBeGreaterThan(128);
        expect(retained!.getChannelData(0)[0]).toBe(0);
        expect(retained!.getChannelData(0).at(-1)).toBe(retained!.length - 1);
        const requiredLastFrame = Math.round((52.075 - 51.1) * context.sampleRate) - 1;
        expect(
            retained!.getChannelData(0)[requiredLastFrame],
            `retained ${retained!.length} producer frames; punch out needs frame ${requiredLastFrame}`
        ).toBe(requiredLastFrame);
        expect(retained!.length).toBeGreaterThan(requiredLastFrame);
        expectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const committedClips = structuredClone(trackStore.value!.tracks[0]!.clips);
        const committedLanes = structuredClone(takeLaneStore.value!.lanes);
        await undo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual([]);
        expect(takeLaneStore.value!.lanes).toEqual([]);
        expectProjection();
        await redo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual(committedClips);
        expect(takeLaneStore.value!.lanes).toEqual(committedLanes);
        expect(audioBufferCache.get(clip.audioBufferId)).toBe(retained);
        expectProjection();
    });

    it('keeps automatic punch sample zero on a seam sounded before recorder admission settles', async () => {
        let admitMedia!: () => void;
        const mediaStream = {
            getTracks: () => [{ stop: vi.fn() }],
            getAudioTracks: () => [{ getSettings: () => ({ channelCount: 1 }) }],
        };
        const mediaAdmission = new Promise<typeof mediaStream>((resolve) => {
            admitMedia = () => resolve(mediaStream);
        });
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: vi.fn(() => mediaAdmission) },
        });
        transportStore.set({
            ...transportStore.value!,
            playheadPosition: 9.8,
            loopStart: 8,
            loopEnd: 12,
            isLooping: true,
        });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        setPlayback(true);
        await vi.waitFor(
            () =>
                expect(playheadClockRef).toEqual({
                    beat: 9.8,
                    audioTimeSeconds: expect.closeTo(50.1, 10),
                    generation: expect.any(Number),
                    pendingLoopSeam: null,
                    hold: null,
                }),
            { interval: 1 }
        );

        await schedulerTick(50.15);
        await schedulerTick(50.2);
        expect(activeRecordingRef.current).toHaveLength(1);
        expect(activeSessions.size).toBe(0);
        expect(playheadClockRef.beat).toBeCloseTo(10, 10);

        for (const seconds of [
            50.25, 50.3, 50.35, 50.4, 50.45, 50.5, 50.55, 50.6, 50.65, 50.7, 50.75, 50.8, 50.85, 50.9, 50.95, 51, 51.05,
            51.1, 51.15, 51.2, 51.25,
        ]) {
            await schedulerTick(seconds);
        }
        expect(playheadClockRef.beat).toBeCloseTo(8.1, 10);
        expect(playheadClockRef.audioTimeSeconds).toBe(51.25);
        expect(activeSessions.size).toBe(0);

        admitMedia();
        await vi.waitFor(() => expect(activeSessions.get(TRACK_ID)?.status).toBe('starting'), { interval: 1 });
        expect(worker.messages).toEqual(['init']);
        expect(publication()).toMatchObject({
            status: 'stable',
            sampleCount: 0,
            sampleZeroContextFrame: null,
        });
        expect(audioRecordingStore.value?.isRecording).toBe(false);

        worker.onmessage?.({ data: { type: 'ready' } });
        expect(activeSessions.get(TRACK_ID)?.status).toBe('recording');
        expect(worker.messages).toEqual(['init', 'start']);
        expect(audioRecordingStore.value?.isRecording).toBe(true);
        processor.process([[]]);
        expect(publication()).toMatchObject({ sampleCount: 0, sampleZeroContextFrame: null });

        await schedulerTick(51.3);
        expect(playheadClockRef.beat).toBeCloseTo(8.2, 10);
        expect(playheadClockRef.audioTimeSeconds).toBe(51.3);
        const sampleZeroContextFrame = 2_462_400;
        vi.stubGlobal('currentFrame', sampleZeroContextFrame);
        processor.process([[Float32Array.from({ length: 128 }, (_value, index) => index)]]);
        expect(publication()).toMatchObject({
            status: 'stable',
            sampleCount: 128,
            sampleZeroContextFrame,
        });

        await schedulerTick(51.35);
        hardware.now = 51.4;
        await stopPlayback();
        const [clip] = trackStore.value!.tracks[0]!.clips;
        expect(clip).toBeDefined();
        expect(clip!.startBeat - (clip!.audioOffsetBeats ?? 0)).toBeCloseTo(8, 10);
        const media = audioBufferCache.get(clip!.audioBufferId!);
        expect(media?.length).toBe(128);
        expect(media?.duration).toBe(128 / context.sampleRate);
        expect(media?.getChannelData(0)[0]).toBe(0);
        expect(media?.getChannelData(0)[127]).toBe(127);
        expect(media?.getChannelData(0)[128]).toBeUndefined();
        expectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const committedClips = structuredClone(trackStore.value!.tracks[0]!.clips);
        const committedLanes = structuredClone(takeLaneStore.value!.lanes);
        await undo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual([]);
        expect(takeLaneStore.value!.lanes).toEqual([]);
        expectProjection();
        await redo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual(committedClips);
        expect(takeLaneStore.value!.lanes).toEqual(committedLanes);
        expectProjection();
    });

    it.each([false, true])(
        'joins retained real native callback dates to worklet sample zero across the first wrap (unobserved map gap=%s)',
        async (mapGap) => {
            hardware.latencySeconds = 0;
            hardware.outputDateAvailable = false;
            vi.spyOn(performance, 'now').mockImplementation(() => hardware.now * 1000);
            hardware.rollGate = Promise.resolve();
            transportStore.set({ ...transportStore.value!, playheadPosition: 7, isLooping: true });
            setPlayback(true);
            await vi.waitFor(() => expect(playheadClockRef.beat).toBe(7));
            nativeLiveGraphSession.audibleCarrier = true;
            const geometry = {
                secondsAtBeat: (beat: number) => beat / 2,
                beatAtSeconds: (seconds: number) => seconds * 2,
                isLooping: true,
                loopStart: 8,
                loopEnd: 12,
            };
            const rootIdentity = captureProjectRootIdentity();
            const owner = { identity: rootIdentity, isCurrent: () => captureProjectRootIdentity() === rootIdentity };
            nativeRecordingCaptureClockState.retainAdmission(geometry, 7, false, undefined, owner);
            const observe = (seconds: number): void => {
                hardware.now = seconds;
                const beat = seconds < 52.5 ? 7 + (seconds - 50) * 2 : 8 + (seconds - 52.5) * 2;
                nativeRecordingCaptureClockState.observe(
                    {
                        ...stoppedEngineTransportPosition,
                        running: true,
                        playing: true,
                        batchesApplied: mapGap && seconds >= 52.75 ? 9 : 7,
                        positionSeconds: beat / 2,
                        playheadFrame: Math.round((beat / 2) * 48000),
                        loopWraps: seconds < 52.5 ? 0 : 1,
                        captureClock: {
                            epoch: 1,
                            streamEpoch: 1,
                            sampleRate: 48000,
                            presentationSeconds: seconds,
                            quality: 'estimated',
                            uncertaintySeconds: null,
                        },
                        captureClockQuery: { epoch: 1, enteredSeconds: seconds, leavingSeconds: seconds },
                    },
                    seconds,
                    seconds
                );
            };
            observe(50);
            toggleRecording();
            await vi.waitFor(() => expect(activeSessions.has(TRACK_ID)).toBe(true));
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const originalClipId = activeRecordingRef.current[0]!;
            worker.onmessage?.({ data: { type: 'ready' } });
            const zero = 50 * context.sampleRate;
            for (let offset = 0; offset < 144000; offset += 128) {
                vi.stubGlobal('currentFrame', zero + offset);
                processor.process([
                    [Float32Array.from({ length: Math.min(128, 144000 - offset) }, (_value, index) => offset + index)],
                ]);
            }
            expect(publication()).toMatchObject({ sampleZeroContextFrame: zero, sampleCount: 144000 });
            for (const seconds of [50.25, 50.5, 50.75, 51, 51.25, 51.5, 51.75, 52, 52.25, 52.5, 52.75, 53]) {
                hardware.outputDateAvailable = seconds >= 52.75;
                if (mapGap && seconds === 52.75) {
                    nativeRecordingCaptureClockState.retainAdmission(
                        { ...geometry, loopStart: 9 },
                        9,
                        false,
                        undefined,
                        owner
                    );
                }
                if (!mapGap || seconds !== 52.5) {
                    observe(seconds);
                }
                await schedulerTick(seconds);
            }
            await stopPlayback();
            const [clip] = trackStore.value!.tracks[0]!.clips;
            expect(clip).toMatchObject({ id: originalClipId, startBeat: mapGap ? 0 : 7, muted: mapGap });
            const takes = takeLaneStore.value!.lanes[0]!.takes;
            if (mapGap) {
                expect(takes).toHaveLength(1);
                expect(takes[0]).not.toHaveProperty('passSourceEndSeconds');
                expect(clip!.name).toBe('Recovered recording — align before playback');
            } else {
                expect(takes).toHaveLength(2);
                expect(
                    [...takes]
                        .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!)
                        .map((take) => [take.passDepthSeconds, take.passSourceEndSeconds])
                ).toEqual([
                    [0.5, 2.5],
                    [2.5, 3],
                ]);
            }
            const media = audioBufferCache.get(clip!.audioBufferId!)!;
            expect(media.getChannelData(0)[12000]).toBe(12000);
            expect(media.getChannelData(0)[17999]).toBe(17999);
            expect(media.getChannelData(0)[143999]).toBe(143999);
            expect(undoHistoryStore.value!.past).toHaveLength(1);
            expectProjection();
            await undo();
            expect(trackStore.value!.tracks[0]!.clips).toEqual([]);
            expect(takeLaneStore.value!.lanes).toEqual([]);
            expectProjection();
            await redo();
            expect(trackStore.value!.tracks[0]!.clips).toEqual([clip]);
            expect(takeLaneStore.value!.lanes[0]!.takes).toEqual(takes);
            expectProjection();
        }
    );

    it('retires a producer clock when its captured session ends without adopting successor PCM', async () => {
        let readFirst: Parameters<NonNullable<Parameters<typeof startAudioRecording>[3]>>[0] | undefined;
        expect(
            await startAudioRecording(TRACK_ID, vi.fn(), null, (read) => {
                readFirst = read;
            })
        ).toBe(true);
        expect(readFirst?.()).toEqual({ status: 'pending' });
        worker.onmessage?.({ data: { type: 'ready' } });
        vi.stubGlobal('currentFrame', 50.4 * context.sampleRate);
        processor.process([[new Float32Array(128)]]);
        expect(readFirst?.()).toEqual({
            status: 'captured',
            contextSeconds: 50.4,
            capturedThroughContextSeconds: (50.4 * context.sampleRate + 128) / context.sampleRate,
        });
        await stopAudioRecording();
        expect(readFirst?.()).toEqual({ status: 'unavailable' });

        let readNext: typeof readFirst;
        expect(
            await startAudioRecording(TRACK_ID, vi.fn(), null, (read) => {
                readNext = read;
            })
        ).toBe(true);
        expect(readNext?.()).toEqual({ status: 'pending' });
        worker.onmessage?.({ data: { type: 'ready' } });
        vi.stubGlobal('currentFrame', 60 * context.sampleRate);
        processor.process([[new Float32Array(128)]]);
        expect(readNext?.()).toEqual({
            status: 'captured',
            contextSeconds: 60,
            capturedThroughContextSeconds: (60 * context.sampleRate + 128) / context.sampleRate,
        });
        expect(readFirst?.()).toEqual({ status: 'unavailable' });
        await stopAudioRecording();
    });
});
