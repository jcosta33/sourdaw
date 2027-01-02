import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort, flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import { createCrdtDoc, registerCrdtStorageRuntime, removeCrdtDoc, resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState } from '#/modules/MIDI/stores';
import { playheadClockRef, setGestureClockSource, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import {
    defaultTransportState,
    getSchedulerTimingDiagnostics,
    getTransportHandlers,
    projectPpqEndpoints,
    resolveTempoAtBeat,
    stopPlayback,
    toggleRecording,
} from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { readRecordingPublication } from '../../../models/RecordingRingProtocol';
import { clearRuntimeAudioBufferCache } from '../../../stores/audioBufferCache';
import { importWorkletProcessor } from '../../../testing/importWorkletProcessor';
import { nativeLiveGraphSession } from '../../../useCases/livePlayback/nativeLiveGraphSessionState';
import { nativeRecordingCaptureClockState } from '../../../useCases/livePlayback/nativeRecordingCaptureClock';
import { scheduleTrackClips } from '../../../useCases/offlineRender/scheduleTrackClips';
import { activeSessions } from '../recordingSession';

import {
    assertBrowserLoopbackAligned,
    BROWSER_VIRTUAL_LOOPBACK_MAX_OFFSET_SAMPLES,
    encodeWavFromSab,
    makeClickAndSweep,
    measureBrowserOffset,
    MIN_LOOPBACK_CORRELATION,
    VirtualLoopbackCable,
} from './virtualLoopbackFixture';

export { BROWSER_VIRTUAL_LOOPBACK_MAX_OFFSET_SAMPLES, MIN_LOOPBACK_CORRELATION };

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillAudioEngineToken(audioEngine);
});

registerDeviceEnginePorts();

type Processor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
    process(inputs: Float32Array[][]): boolean;
};

const hardware = vi.hoisted(() => ({
    now: 50,
    sampleRate: 48000,
    baseLatencySeconds: 0,
    outputLatencySeconds: 0,
    recordingBackings: new Map<string, ArrayBuffer>(),
    schedulerWorker: null as { onmessage: ((event: { data: unknown }) => void) | null; generation: number; sequence: number } | null,
    readyWorkers: [] as Array<{ onmessage: ((event: { data: unknown }) => void) | null }>,
}));

const context = {
    get sampleRate() {
        return hardware.sampleRate;
    },
    state: 'running' as const,
    get baseLatency() {
        return hardware.baseLatencySeconds;
    },
    get outputLatency() {
        return hardware.outputLatencySeconds;
    },
    get currentTime() {
        return hardware.now;
    },
    getOutputTimestamp: () => ({ contextTime: hardware.now, performanceTime: hardware.now * 1000 }),
    createGain: () => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
        gain: { value: 1, cancelScheduledValues: vi.fn(), cancelAndHoldAtTime: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    }),
    createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
    createBuffer: (numberOfChannels: number, length: number, sampleRate: number): AudioBuffer => {
        const pcm = new Float32Array(length);
        return {
            duration: length / sampleRate,
            length,
            sampleRate,
            numberOfChannels,
            getChannelData: () => pcm,
            copyFromChannel: (target, _channel, offset = 0) => target.set(pcm.subarray(offset, offset + target.length)),
            copyToChannel: (source, _channel, offset = 0) => pcm.set(source, offset),
        };
    },
};

const audioEngine = {
    get context() {
        return context;
    },
    beginAudioPreviewIntent: () => ({ signal: new AbortController().signal, isCurrent: () => true, release: vi.fn() }),
    setTransportInfo: vi.fn(),
    scheduleClick: vi.fn(),
} as unknown as AudioEngine;

vi.mock('../../../useCases/scheduling/getCurrentTime', () => ({ getCurrentTime: () => hardware.now }));
vi.mock('../../../useCases/engineAccess/ensureTrackStrip', () => ({ ensureTrackStrip: () => ({ gainNode: {} }) }));
vi.mock('../../../useCases/scheduling/createBufferSource', () => ({
    createBufferSource: () => ({ connect: vi.fn(), disconnect: vi.fn(), playbackRate: { value: 1 }, start: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../../../useCases/engineAccess/resumeEngine', () => ({ resumeEngine: () => Promise.resolve() }));
vi.mock('../../../useCases/livePlayback/nativeLiveGraphSessionOffered', () => ({ nativeLiveGraphSessionOffered: () => false }));
vi.mock('../../../useCases/scheduling/stopAllScheduled', () => ({ stopAllScheduled: vi.fn() }));
vi.mock('../../../useCases/engineAccess/refreshSidechainAlignment', () => ({ refreshSidechainAlignment: vi.fn() }));
vi.mock('../../../useCases/adjustmentLayer/scheduleAdjustmentLayers', () => ({ scheduleAdjustmentLayers: vi.fn() }));
vi.mock('../../../useCases/trackAudioControls/cancelTrackAutomationRamps', () => ({ cancelTrackAutomationRamps: vi.fn() }));
vi.mock('../../../useCases/livePlayback/stopNativeLiveGraphSession', () => ({ stopNativeLiveGraphSession: () => Promise.resolve() }));
vi.mock('../../../useCases/livePlayback/readNativeEnginePlayheadSeconds', () => ({ readNativeEnginePlayheadSeconds: () => null }));
vi.mock('#/modules/Arrangement/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: () => ({
        acceptance: 'accepted' as const,
        application: 'applied' as const,
        correlation: { appRevision: 0, projectRevision: 'virtual-loopback-fixture' },
        runtimeRevision: 1,
    }),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/Automation/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Automation/useCases')>()),
    startAutomationRecording: vi.fn(),
    stopAutomationRecording: vi.fn(),
    applyModulation: vi.fn(),
    applyModulationToEngine: vi.fn(),
}));

const TRACK_ID = 'loopback-track';
const QUANTUM_FRAMES = 128;
let processor: Processor;
let processorConstructor: (new () => Processor) | undefined;

function flushReadyWorkers(): void {
    while (hardware.readyWorkers.length > 0) {
        hardware.readyWorkers.shift()?.onmessage?.({ data: { type: 'ready' } });
    }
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
        data: { type: 'tick', generation: scheduler.generation, sequence: ++scheduler.sequence, scheduledAtMs: received - 2, sentAtMs: received },
    });
    await vi.waitFor(() => expect(getSchedulerTimingDiagnostics().ticksSettled).toBe(settled + 1), { interval: 1 });
}

async function pumpCableAndTicks(input: {
    startFrame: number;
    endFrame: number;
    cable: VirtualLoopbackCable;
    sampleAtTime: (contextSeconds: number) => number;
    tickIntervalQuanta?: number;
}): Promise<void> {
    const { startFrame, endFrame, cable, sampleAtTime, tickIntervalQuanta = 8 } = input;
    const block = new Float32Array(QUANTUM_FRAMES);
    let quantumIndex = 0;
    for (let frame = startFrame; frame < endFrame; frame += QUANTUM_FRAMES) {
        flushReadyWorkers();
        for (let i = 0; i < QUANTUM_FRAMES; i++) {
            block[i] = cable.step(sampleAtTime((frame + i) / hardware.sampleRate));
        }
        hardware.now = frame / hardware.sampleRate;
        vi.stubGlobal('currentFrame', frame);
        processor.process([[block]]);
        quantumIndex += 1;
        if (quantumIndex % tickIntervalQuanta === 0 && hardware.schedulerWorker) {
            await schedulerTick((frame + QUANTUM_FRAMES) / hardware.sampleRate);
            await Promise.resolve();
            flushReadyWorkers();
        }
    }
    flushReadyWorkers();
}

async function renderCommittedTrack(regionStartBeat: number, frameCount: number): Promise<Float32Array> {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID);
    if (!track) {
        throw new Error('Expected committed track in trackStore');
    }
    const carrier = new Float32Array(frameCount);
    const offlineCtx = {
        sampleRate: hardware.sampleRate,
        currentTime: 0,
        createGain: context.createGain,
        createBufferSource: () => {
            const source = {
                buffer: null as AudioBuffer | null,
                connect: vi.fn(),
                playbackRate: { value: 1 },
                start: (when: number, offset: number, duration: number) => {
                    const destFrame = Math.round(when * hardware.sampleRate);
                    const srcFrame = Math.round(offset * hardware.sampleRate);
                    const count = Math.round(duration * hardware.sampleRate);
                    const pcm = source.buffer?.getChannelData(0);
                    if (!pcm) {
                        throw new Error('Offline source started without PCM buffer');
                    }
                    const copyLen = Math.min(count, pcm.length - srcFrame, carrier.length - destFrame);
                    for (let i = 0; i < copyLen; i++) {
                        carrier[destFrame + i] = (carrier[destFrame + i] ?? 0) + (pcm[srcFrame + i] ?? 0);
                    }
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
        durationSeconds: frameCount / hardware.sampleRate,
        regionEndSeconds: frameCount / hardware.sampleRate,
        defaultTempo: transportStore.value?.tempo ?? 120,
        changes: tempoMapStore.value?.changes ?? [],
        regionStartBeat,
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
    return carrier;
}

async function recordManualAndRender(options: {
    startBeat: number;
    cableDelayFrames: number;
    ref: Float32Array;
    preRollSample?: number;
    renderFrames?: number;
    countInBars?: number;
    afterClear?: () => void;
}): Promise<Float32Array> {
    const { startBeat, cableDelayFrames, ref, preRollSample = 0, renderFrames = ref.length, countInBars = 0, afterClear } = options;
    const existingClips = trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.clips ?? [];
    for (const clip of existingClips) {
        await executeAppAction({ type: 'removeClip', payload: { clipId: clip.id } }, { skipUndo: true });
    }
    afterClear?.();
    transportStore.set({
        ...defaultTransportState,
        tempo: 120,
        playheadPosition: startBeat,
        countInEnabled: countInBars > 0,
        countInBars,
    });
    hardware.now = 50;
    const cable = new VirtualLoopbackCable(cableDelayFrames);
    if (countInBars > 0) {
        vi.useFakeTimers();
        toggleRecording();
        hardware.now = 52;
        await vi.advanceTimersByTimeAsync(2000 * countInBars);
        vi.useRealTimers();
    } else {
        toggleRecording();
    }
    await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
    await vi.waitFor(() => expect(transportStore.value?.isPlaying).toBe(true), { interval: 1 });
    const rollSec = playheadClockRef.audioTimeSeconds;
    const captureDurationSec = ref.length / hardware.sampleRate + 0.06;
    await pumpCableAndTicks({
        startFrame: Math.round((rollSec - 0.05) * hardware.sampleRate),
        endFrame: Math.round((rollSec + captureDurationSec) * hardware.sampleRate),
        cable,
        sampleAtTime: (t) => (t < rollSec ? preRollSample : (ref[Math.round((t - rollSec) * hardware.sampleRate)] ?? 0)),
    });
    hardware.now = rollSec + captureDurationSec;
    await stopPlayback();
    return renderCommittedTrack(startBeat, renderFrames);
}

describe('browser web-audio virtual loopback alignment', () => {
    beforeEach(async () => {
        vi.mocked(notifyUser).mockClear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('virtual-loopback-alignment');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus(createEventBus());
        setActionHistoryMetadataPort({ record: () => [], markReverted: () => ({ status: 'unavailable' as const }), clear: () => undefined });
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0, isLooping: false });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        await executeAppAction({ type: 'addTrack', payload: { id: TRACK_ID, kind: 'audio', name: 'Loopback' } }, { skipUndo: true });
        await executeAppAction({ type: 'armTrack', payload: { trackId: TRACK_ID, armed: true } }, { skipUndo: true });
        hardware.now = 50;
        hardware.sampleRate = 48000;
        hardware.baseLatencySeconds = 0;
        hardware.outputLatencySeconds = 0;
        hardware.recordingBackings.clear();
        hardware.schedulerWorker = null;
        hardware.readyWorkers = [];
        nativeLiveGraphSession.audibleCarrier = false;
        nativeRecordingCaptureClockState.reset();
        setGestureClockSource({ getAudioTimeSeconds: () => hardware.now, readNativeCursorBeats: () => null });
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }], getAudioTracks: () => [{ getSettings: () => ({ channelCount: 1 }) }] }) },
        });
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: {
                getDirectory: async () => ({
                    getFileHandle: async (name: string) => ({
                        getFile: async () => {
                            const backing = hardware.recordingBackings.get(name);
                            if (!backing) {
                                throw new Error(`Missing backing ${name}`);
                            }
                            return { size: backing.byteLength, slice: (start: number, end: number) => ({ arrayBuffer: async () => backing.slice(start, end) }) };
                        },
                    }),
                    removeEntry: async (name: string) => hardware.recordingBackings.delete(name),
                }),
            },
        });
        vi.stubGlobal('AudioWorkletProcessor', class { port = { onmessage: null, postMessage: vi.fn() }; });
        vi.stubGlobal('registerProcessor', (_name: string, Constructor: new () => Processor) => { processorConstructor = Constructor; });
        vi.stubGlobal('currentFrame', 0);
        await importWorkletProcessor('recording-processor');
        processor = new processorConstructor!();
        vi.stubGlobal('AudioWorkletNode', class {
            private readonly owned = new processorConstructor!();
            port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: (data: unknown) => this.owned.port.onmessage?.({ data }) };
            connect = vi.fn();
            disconnect = vi.fn();
            constructor() {
                processor = this.owned;
                this.owned.port.postMessage = (data) => this.port.onmessage?.({ data });
            }
        });
        vi.stubGlobal('Worker', class {
            onmessage: ((event: { data: unknown }) => void) | null = null;
            sab: SharedArrayBuffer | null = null;
            tempFile: string | null = null;
            generation = 0;
            sequence = 0;
            terminate = vi.fn();
            addEventListener = vi.fn();
            removeEventListener = vi.fn();
            postMessage(data: { type: string; sab?: SharedArrayBuffer; generation?: number; tempFile?: string }) {
                if (data.type === 'start' && data.generation !== undefined) {
                    this.generation = data.generation;
                    hardware.schedulerWorker = this;
                }
                if (data.type === 'init' && data.sab) {
                    this.sab = data.sab;
                    this.tempFile = data.tempFile ?? null;
                    hardware.readyWorkers.push(this);
                }
                if (data.type === 'stop' && this.sab && this.tempFile) {
                    const pub = readRecordingPublication(new Int32Array(this.sab, 0, RECORDING_RING_CONTROL_INTS));
                    hardware.recordingBackings.set(this.tempFile, encodeWavFromSab(this.sab, hardware.sampleRate));
                    this.onmessage?.({ data: { type: 'finalized', channelCount: 1, frameCount: pub.sampleCount, sampleZeroContextFrame: pub.sampleZeroContextFrame, sampleRate: hardware.sampleRate } });
                }
            }
        });
    });

    afterEach(async () => {
        vi.useRealTimers();
        await stopPlayback();
        expect(activeSessions.size).toBe(0);
        clearRuntimeAudioBufferCache();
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

    it('detects exact nonzero offsets (+1, +7, -5) and throws in assertBrowserLoopbackAligned', async () => {
        const ref = makeClickAndSweep(4800, 384, 640, 3200, hardware.sampleRate);
        hardware.baseLatencySeconds = 100 / hardware.sampleRate;
        hardware.outputLatencySeconds = 60 / hardware.sampleRate;
        for (const err of [1, 7, -5]) {
            const rendered = await recordManualAndRender({ startBeat: 0, cableDelayFrames: 160 + err, ref });
            const measured = measureBrowserOffset(rendered, ref, 32);
            expect(measured.offsetSamples).toBe(err);
            expect(measured.correlation).toBeGreaterThanOrEqual(MIN_LOOPBACK_CORRELATION);
            expect(() => assertBrowserLoopbackAligned(`err=${err}`, rendered, ref, 32)).toThrow(/expected 0-sample alignment/);
        }
    });

    it.each([0, 4])('lands at 0-sample offset when recording from stop at beat %i', async (startBeat) => {
        const ref = makeClickAndSweep(4800, 384, 640, 3200, hardware.sampleRate);
        hardware.baseLatencySeconds = 120 / hardware.sampleRate;
        hardware.outputLatencySeconds = 93 / hardware.sampleRate;
        const rendered = await recordManualAndRender({ startBeat, cableDelayFrames: 213, ref });
        const aligned = assertBrowserLoopbackAligned(`from-stop@${startBeat}`, rendered, ref, 32);
        expect(aligned.offsetSamples).toBe(0);
        expect(aligned.correlation).toBeGreaterThanOrEqual(MIN_LOOPBACK_CORRELATION);
    });

    it('lands at 0-sample offset with count-in enabled and excludes pre-roll audio', async () => {
        const ref = makeClickAndSweep(4800, 384, 640, 3200, hardware.sampleRate);
        hardware.baseLatencySeconds = 80 / hardware.sampleRate;
        hardware.outputLatencySeconds = 57 / hardware.sampleRate;
        const rendered = await recordManualAndRender({ startBeat: 0, cableDelayFrames: 137, ref, preRollSample: 0.3, countInBars: 1 });
        const aligned = assertBrowserLoopbackAligned('count-in', rendered, ref, 32);
        expect(aligned.offsetSamples).toBe(0);
        expect(aligned.correlation).toBeGreaterThanOrEqual(MIN_LOOPBACK_CORRELATION);
    });

    it('lands at 0-sample offset across punch-in and punch-out with pre/post audio', async () => {
        const ref = makeClickAndSweep(9600, 512, 1024, 7000, hardware.sampleRate);
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0, punchInEnabled: true, punchInBeat: 1, punchOutBeat: 1.4 });
        hardware.baseLatencySeconds = 96 / hardware.sampleRate;
        hardware.outputLatencySeconds = 48 / hardware.sampleRate;
        const cable = new VirtualLoopbackCable(144);
        toggleRecording();
        await vi.waitFor(() => expect(transportStore.value?.isPlaying).toBe(true), { interval: 1 });
        const rollSec = playheadClockRef.audioTimeSeconds;
        const punchInSec = rollSec + 0.5;
        const punchOutSec = rollSec + 0.7;
        await pumpCableAndTicks({
            startFrame: Math.round(rollSec * hardware.sampleRate),
            endFrame: Math.round((punchOutSec + 0.1) * hardware.sampleRate),
            cable,
            tickIntervalQuanta: 4,
            sampleAtTime: (t) => {
                if (t < punchInSec) {
                    return 0.25;
                }
                if (t < punchOutSec) {
                    return ref[Math.round((t - punchInSec) * hardware.sampleRate)] ?? 0;
                }
                return -0.2;
            },
        });
        await vi.waitFor(() => expect(activeSessions.size).toBe(0), { interval: 1 });
        const rendered = await renderCommittedTrack(1, ref.length);
        const aligned = assertBrowserLoopbackAligned('punch-in-out', rendered, ref, 32);
        expect(aligned.offsetSamples).toBe(0);
        expect(aligned.correlation).toBeGreaterThanOrEqual(MIN_LOOPBACK_CORRELATION);
    });

    it('lands at 0-sample offset across multiple loop takes', async () => {
        const loopBeats = 1;
        const loopSeconds = 0.5;
        const loopFrames = Math.round(loopSeconds * hardware.sampleRate);
        const ref = makeClickAndSweep(loopFrames, 512, 1024, 16000, hardware.sampleRate);
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 8, loopStart: 8, loopEnd: 9, isLooping: true });
        hardware.baseLatencySeconds = 80 / hardware.sampleRate;
        hardware.outputLatencySeconds = 64 / hardware.sampleRate;
        const cable = new VirtualLoopbackCable(144);
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        await vi.waitFor(() => expect(transportStore.value?.isPlaying).toBe(true), { interval: 1 });
        const rollSec = playheadClockRef.audioTimeSeconds;
        await pumpCableAndTicks({
            startFrame: Math.round((rollSec - 0.05) * hardware.sampleRate),
            endFrame: Math.round((rollSec + 3 * loopSeconds + 0.08) * hardware.sampleRate),
            cable,
            sampleAtTime: (t) => (t < rollSec ? 0 : (ref[Math.round(((t - rollSec) % loopSeconds) * hardware.sampleRate)] ?? 0)),
        });
        hardware.now = rollSec + 3 * loopSeconds + 0.08;
        await stopPlayback();
        const takes = takeLaneStore.value?.lanes[0]?.takes.filter((t) => Math.abs(t.endBeat - t.startBeat - loopBeats) < 0.01) ?? [];
        expect(takes.length).toBeGreaterThanOrEqual(2);
        for (const take of takes) {
            await executeAppAction({ type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: take.id, startBeat: take.startBeat, endBeat: take.endBeat } }, { skipUndo: true });
            const rendered = await renderCommittedTrack(8, loopFrames);
            const aligned = assertBrowserLoopbackAligned(`loop-${take.name}`, rendered, ref, 32);
            expect(aligned.offsetSamples).toBe(0);
            expect(aligned.correlation).toBeGreaterThanOrEqual(MIN_LOOPBACK_CORRELATION);
        }
    });

    it('aligns behind 288-sample compensation delay and rejects uncompensated +288 offset', async () => {
        const pdcFrames = 288;
        const ref = makeClickAndSweep(4800, 384, 640, 3200, hardware.sampleRate);
        hardware.baseLatencySeconds = 80 / hardware.sampleRate;
        hardware.outputLatencySeconds = 40 / hardware.sampleRate;

        const uncompensated = await recordManualAndRender({ startBeat: 0, cableDelayFrames: 120 + pdcFrames, ref });
        const uncompMeasured = measureBrowserOffset(uncompensated, ref, 512);
        expect(uncompMeasured.offsetSamples).toBe(pdcFrames);
        expect(() => assertBrowserLoopbackAligned('pdc-uncompensated', uncompensated, ref, 512)).toThrow();

        const compensated = await recordManualAndRender({
            startBeat: 0,
            cableDelayFrames: 120 + pdcFrames,
            ref,
            afterClear: () => {
                const current = trackStore.value!;
                trackStore.set({
                    ...current,
                    tracks: current.tracks.map((track) =>
                        track.id === TRACK_ID
                            ? {
                                  ...track,
                                  devices: [
                                      {
                                          id: 'pdc-comp',
                                          name: 'Compressor',
                                          type: 'builtin-compressor',
                                          bypassed: false,
                                          parameterValues: {},
                                      },
                                  ],
                              }
                            : track
                    ),
                });
            },
        });
        const aligned = assertBrowserLoopbackAligned('pdc-compensated', compensated.subarray(0, ref.length), ref, 64);
        expect(aligned.offsetSamples).toBe(0);
        expect(aligned.correlation).toBeGreaterThanOrEqual(MIN_LOOPBACK_CORRELATION);
    });

    it.each([
        { sampleRate: 44100, bufferFrames: 64 },
        { sampleRate: 44100, bufferFrames: 256 },
        { sampleRate: 48000, bufferFrames: 128 },
        { sampleRate: 48000, bufferFrames: 512 },
    ])('lands at 0-sample offset at $sampleRate Hz / $bufferFrames-frame latency', async ({ sampleRate, bufferFrames }) => {
        hardware.sampleRate = sampleRate;
        const ref = makeClickAndSweep(4800, 384, 640, 3200, sampleRate);
        const baseFrames = Math.floor(bufferFrames / 2) + 17;
        hardware.baseLatencySeconds = baseFrames / sampleRate;
        hardware.outputLatencySeconds = (bufferFrames - baseFrames) / sampleRate;
        const rendered = await recordManualAndRender({ startBeat: 0, cableDelayFrames: bufferFrames, ref });
        const aligned = assertBrowserLoopbackAligned(`${sampleRate}Hz-${bufferFrames}f`, rendered, ref, 32);
        expect(aligned.offsetSamples).toBe(0);
        expect(aligned.correlation).toBeGreaterThanOrEqual(MIN_LOOPBACK_CORRELATION);
    });
});
