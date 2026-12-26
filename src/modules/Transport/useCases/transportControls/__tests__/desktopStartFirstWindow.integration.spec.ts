import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { audioBufferCache } from '#/modules/AudioEngine/stores';

import { defaultTransportState } from '../../../models/TransportState';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { disposePlayheadScheduler } from '../../playheadScheduler/disposePlayheadScheduler';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';
import { SCHEDULE_AHEAD_SECONDS } from '../../playheadScheduler/projectLoopSeamWindow';
import { metronomeSchedulingState } from '../../scheduling/metronomeSchedulingState';
import { recordingLifecycle } from '../recordingLifecycle';
import { startPlayback } from '../startPlayback';
import { stopPlayback } from '../stopPlayback';
import { toggleRecording } from '../toggleRecording';

registerDeviceEnginePorts();

const SAMPLE_RATE = 48_000;
const CLICK_CLIP_DURATION_SECONDS = 0.004;
const CLICK_CLIP_DURATION_BEATS = 0.008; // 4 ms at 120 BPM

type WireCommandRecord = {
    contextTime: number;
    command: Record<string, unknown>;
};

const desktop = vi.hoisted(() => ({
    offered: true,
    wireCommands: [] as WireCommandRecord[],
    rollCalls: [] as WireCommandRecord[],
    batchSeq: 0,
    installedMaps: null as unknown,
    warmRequests: [] as unknown[],
    ownerSeq: 0,
    leaseSeq: 0,
    owners: new Set<string>(),
    leases: new Map<string, string>(),
    materials: new Set<string>(),
    onSetMaps: null as null | ((maps: unknown) => Promise<void> | void),
    onPosition: null as null | (() => Record<string, unknown>),
    onApply: null as null | ((batch: Record<string, unknown>) => Promise<void> | void),
    onRollSent: null as null | (() => void),
    reset() {
        this.offered = true;
        this.wireCommands = [];
        this.rollCalls = [];
        this.batchSeq = 0;
        this.installedMaps = null;
        this.warmRequests = [];
        this.owners.clear();
        this.leases.clear();
        this.materials.clear();
        this.onSetMaps = null;
        this.onPosition = null;
        this.onApply = null;
        this.onRollSent = null;
    },
}));

function textField(record: Record<string, unknown> | undefined, key: string): string {
    const value = record?.[key];
    return typeof value === 'string' ? value : '';
}

type SourdawWindow = Window & { sourdaw?: Record<string, unknown> };
let hadPriorSourdaw = false;
let priorSourdaw: Record<string, unknown> | undefined;

async function handleFakeDesktopInvoke(command: string, args: readonly unknown[]): Promise<unknown> {
    if (command === 'map_graph_batch') {
        return { commands: [], issues: [] };
    }
    if (command === 'timeline_sample_lifecycle') {
        const request = args[0] as Record<string, unknown> | undefined;
        const action = request?.action;
        if (action === 'open') {
            const owner = `owner-${++desktop.ownerSeq}`;
            desktop.owners.add(owner);
            return { owner };
        }
        if (action === 'prepare') {
            const owner = textField(request, 'owner');
            const lease = `lease-${++desktop.leaseSeq}`;
            desktop.leases.set(lease, owner);
            const list = (request?.materials as Array<Record<string, unknown>> | undefined) ?? [];
            const missing = list.filter(
                (row) => !desktop.materials.has(`${owner}:${textField(row, 'sourceId')}:${textField(row, 'version')}`)
            );
            return { lease, missing };
        }
        if (action === 'release') {
            desktop.leases.delete(textField(request, 'lease'));
            return { released: true };
        }
        if (action === 'retire') {
            desktop.owners.delete(textField(request, 'owner'));
            return { complete: true, remainingReaders: 0, pendingFence: false };
        }
        return {};
    }
    if (command === 'engine_transport_set_maps') {
        const maps = args[0] as { loopRegion?: { enabled?: boolean } } | undefined;
        if (desktop.onSetMaps) {
            await desktop.onSetMaps(maps);
        }
        desktop.installedMaps = maps;
        return {
            sampleRate: SAMPLE_RATE,
            tempoSegments: 1,
            timeSignatureSegments: 1,
            loopEnabled: maps?.loopRegion?.enabled === true,
            admittedBatch: ++desktop.batchSeq,
        };
    }
    if (command === 'engine_transport_position') {
        if (desktop.onPosition) return desktop.onPosition();
        return {
            running: true,
            playing: true,
            positionSeconds: 0,
            playheadFrame: 0,
            loopWraps: 0,
            batchesApplied: desktop.batchSeq,
            tempo: 120,
            timeSigNum: 4,
            timeSigDenom: 4,
            masterPeak: 0,
            stripPeaks: {},
            tunerTelemetry: {},
        };
    }
    if (command === 'apply_graph_commands') {
        const batch = (args[0] as Record<string, unknown> | undefined) ?? {};
        if (desktop.onApply) {
            await desktop.onApply(batch);
        }
        const commands = (batch.commands as Array<Record<string, unknown>> | undefined) ?? [];
        for (const entry of commands) {
            const record = { contextTime: ctxTime.now, command: entry };
            desktop.wireCommands.push(record);
            if (entry.kind === 'set-transport' && entry.playing === true) {
                desktop.rollCalls.push(record);
                desktop.onRollSent?.();
            }
        }
        const admittedBatch = ++desktop.batchSeq;
        const warm = batch.warmTransport;
        if (warm) desktop.warmRequests.push(warm);
        const claim =
            typeof warm === 'object' &&
            warm !== null &&
            'kind' in warm &&
            warm.kind === 'claim' &&
            'maps' in warm &&
            JSON.stringify(warm.maps) === JSON.stringify(desktop.installedMaps);
        const engineIncarnation = 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:0';
        return {
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
            admittedBatch,
            ...(claim
                ? {
                      warmTransportReceipt: {
                          engineIncarnation,
                          topologyFence: admittedBatch,
                          sampleRate: SAMPLE_RATE,
                      },
                  }
                : {}),
            ...(desktop.onPosition ? { engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:0' } : {}),
        };
    }
    return {};
}

async function handleFakeDesktopInvokeBinary(command: string, args: readonly unknown[]): Promise<unknown> {
    if (command === 'register_timeline_material') {
        const lease = typeof args[0] === 'string' ? args[0] : '';
        const sampleId = typeof args[1] === 'string' ? args[1] : '';
        const version = typeof args[2] === 'string' ? args[2] : '';
        const owner = desktop.leases.get(lease) ?? '';
        desktop.materials.add(`${owner}:${sampleId}:${version}`);
        return { frames: 192 };
    }
    if (command === 'register_timeline_sample') {
        return { frames: 192 };
    }
    return {};
}

function installFakeSourdawBridge(): void {
    const host = window as SourdawWindow;
    hadPriorSourdaw = 'sourdaw' in host;
    priorSourdaw = host.sourdaw;
    host.sourdaw = {
        invoke: vi.fn(handleFakeDesktopInvoke),
        invokeBinary: vi.fn(handleFakeDesktopInvokeBinary),
        listen: vi.fn(() => () => undefined),
        stream: vi.fn(async () => undefined),
    };
}

function restoreSourdawBridge(): void {
    const host = window as SourdawWindow;
    if (hadPriorSourdaw) {
        host.sourdaw = priorSourdaw;
    } else {
        delete host.sourdaw;
    }
}

const { ctxTime, audioContextStub } = vi.hoisted(() => {
    const ctxTime = { now: 8 };
    const audioContextStub = {
        sampleRate: 48_000,
        baseLatency: 0,
        outputLatency: 0,
        get currentTime() {
            return ctxTime.now;
        },
        createGain: () => ({
            gain: {
                value: 1,
                cancelScheduledValues: vi.fn(),
                cancelAndHoldAtTime: vi.fn(),
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        }),
    } as unknown as AudioContext;
    return { ctxTime, audioContextStub };
});

const transportStoreState: { value: typeof defaultTransportState | null } = { value: null };
const transportSubscribers = new Set<() => void>();
const tempoMapStoreState: { value: { changes: unknown[] } | null } = { value: { changes: [] } };
const trackStoreState: { value: { tracks: unknown[] } | null } = { value: { tracks: [] } };
const takeStoreState: { value: { lanes: unknown[] } } = { value: { lanes: [] } };
const midiStoreState: {
    value: { notesByClipId: Record<string, unknown[]>; probabilitySeed: number } | null;
} = { value: null };
const projectRoot = { current: 'desktop-start-root' };

const clickPcm = new Float32Array(Math.round(CLICK_CLIP_DURATION_SECONDS * SAMPLE_RATE));
clickPcm.fill(0.9);
const clickBuffer = {
    sampleRate: SAMPLE_RATE,
    length: clickPcm.length,
    duration: CLICK_CLIP_DURATION_SECONDS,
    numberOfChannels: 1,
    getChannelData: () => clickPcm,
} as unknown as AudioBuffer;

const trackStripStub = {
    gainNode: {},
    deviceNodes: [] as unknown[],
    preFaderTap: { connect: () => {} },
};

const scheduleClickSpy = vi.hoisted(() => vi.fn<(time: number, isAccent: boolean, volume: number) => void>());
const scheduleNoteSpy = vi.hoisted(() =>
    vi.fn<(ctx: unknown, destination: unknown, pitch: number, startTime: number, ...rest: unknown[]) => unknown>()
);
const synthVoices = vi.hoisted(() => ({
    getDrumKitDefByIndex: () => null,
    scheduleDrumKitNote: vi.fn(),
    scheduleKitNote: vi.fn(),
    scheduleNote: scheduleNoteSpy,
    getSynthParamsFromDevices: vi.fn(),
}));

type SourceStart = {
    buffer: AudioBuffer | null;
    playbackRate: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn<(when: number, offset: number, duration: number) => void>>;
};
const sources: SourceStart[] = [];
const carrierClaims: string[][] = [];
let useRealStopActiveRecording = false;
let seededClickBuffer = false;
let onFirstSource: (() => void) | null = null;
const notes: { pitch: number; time: number; emittedAt: number }[] = [];
const clickEvents: { time: number; isAccent: boolean; volume: number; emittedAt: number }[] = [];
const transportPublications: unknown[][] = [];

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    return { ...actual, getCrdtDoc: actual.getCrdtDoc, captureProjectRootIdentity: () => projectRoot.current };
});
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        gainEnvelopeStore: { value: null },
        appendClipToTrack: vi.fn(),
        clipSelectionStore: { value: null },
        resolveEligibleClipWriteTarget: vi.fn(),
        updateClipInStore: vi.fn(() => false),
        trackStore: {
            get value() {
                return trackStoreState.value;
            },
            subscribe: () => () => undefined,
        },
        takeLaneStore: {
            get value() {
                return takeStoreState.value;
            },
            subscribe: () => () => undefined,
        },
        activeRecordingRef: { current: [] },
        getGainEnvelopeSeries: () => undefined,
        getTrackEligibility: () => ({ acceptsRecording: true }),
        persistDeviceParam: vi.fn(),
        resolveEligibleDeviceWriteTarget: vi.fn(),
    };
});
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return midiStoreState.value;
        },
        subscribe: () => () => undefined,
    },
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    resetMidiState: vi.fn(),
}));
vi.mock('../../../stores/transportStore', () => ({
    transportStore: {
        get value() {
            return transportStoreState.value;
        },
        set(next: typeof defaultTransportState | null) {
            transportStoreState.value = next;
            for (const listener of [...transportSubscribers]) {
                listener();
            }
        },
        subscribe(listener: () => void) {
            transportSubscribers.add(listener);
            return () => {
                transportSubscribers.delete(listener);
            };
        },
    },
}));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: {
        get value() {
            return tempoMapStoreState.value;
        },
        subscribe: () => () => undefined,
    },
}));
vi.mock('../../../stores/timeSignatureMapStore', () => ({
    timeSignatureMapStore: { value: { changes: [] }, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Toaster/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Toaster/stores')>()),
    toasterStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return { ...actual, automationStore: { value: null, subscribe: () => () => undefined } };
});
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        ...actual,
        startAutomationRecording: vi.fn(),
        stopAutomationRecording: vi.fn(),
        applyModulation: vi.fn(),
        applyModulationToEngine: vi.fn(),
        getAutomationValueAtBeat: vi.fn(() => null),
        isRecordingAutomation: vi.fn(() => false),
    };
});
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        collaborationAssetTransfer: {
            read: () => ({ isSessionActive: () => false, current: () => null }),
        },
        getTrackStoreState: () => trackStoreState.value,
        takeOwnsRecordingRoot: vi.fn(() => true),
        admitRecordingCaptureClock: vi.fn(),
        observeRecordingPassEntry: vi.fn(),
        prepareRecoveredRecording: vi.fn(),
        discardRecording: vi.fn(),
        startRecording: vi.fn(() => []),
        captureRecordingCommitRetirement: () => () => undefined,
        hasAutomaticRecordingMidiCapture: () => false,
        stopRecording: vi.fn(),
        addTakeLane: vi.fn(),
        addTake: vi.fn(),
        stageRecordingTake: vi.fn(),
        commitRecording: vi.fn(),
        updateClip: vi.fn(),
        resolveClipsWithComping: (_trackId: string, clips: { startBeat: number; endBeat: number }[]) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: clip.startBeat,
            })),
        getSynthParamsForTrack: () => ({}),
    };
});
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        builtinSynthVoice: { read: () => synthVoices, configure: vi.fn() },
        ensureCachedAudioBuffersDurable: vi.fn(),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        getAudioContext: () => audioContextStub,
        getCurrentTime: () => ctxTime.now,
        scheduleClick: scheduleClickSpy,
        getCompensationDelay: () => 0,
        ensureTrackStrip: () => trackStripStub,
        getTrackStrip: () => trackStripStub,
        registerScheduledSource: vi.fn(),
        scheduleFaustNote: vi.fn(),
        stopAllScheduled: vi.fn(),
        cancelTrackAutomationRamps: vi.fn(),
        startAudioRecording: vi.fn(async () => true),
        stopAudioRecording: vi.fn(async () => undefined),
        openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
        refreshSidechainAlignment: vi.fn(),
        scheduleAdjustmentLayers: vi.fn(),
        createBufferSource: () => {
            const source: SourceStart = {
                buffer: null,
                playbackRate: { value: 1 },
                connect: vi.fn(),
                disconnect: vi.fn(),
                stop: vi.fn(),
                start: vi.fn<(when: number, offset: number, duration: number) => void>(),
            };
            sources.push(source);
            if (sources.length === 1) {
                onFirstSource?.();
            }
            return source;
        },
        getCachedAudioBuffer: () => clickBuffer,
        resumeEngine: () => Promise.resolve(),
        AudioEngineToken: {
            context: audioContextStub,
            beginAudioPreviewIntent: () => ({
                signal: new AbortController().signal,
                isCurrent: () => true,
                release: vi.fn(),
            }),
            setTransportInfo: (...args: unknown[]) => transportPublications.push(args),
        },
        readAudioEngine: () => ({
            context: audioContextStub,
            beginAudioPreviewIntent: () => ({
                signal: new AbortController().signal,
                isCurrent: () => true,
                release: vi.fn(),
            }),
            setTransportInfo: (...args: unknown[]) => transportPublications.push(args),
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            updateDeviceBypass: vi.fn(),
        }),
    };
});
vi.mock('#/modules/Yeast/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/useCases')>()),
    processYeastMidi: vi.fn(async (input: { events: unknown[] }) => [...input.events]),
    yeastPanic: vi.fn(async () => undefined),
    getYeastSchedulingLookahead: () => ({ earlyBeats: 0, lateBeats: 0 }),
}));
vi.mock('#/modules/Yeast/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/stores')>()),
    readYeastRack: () => ({ processors: [] }),
}));
vi.mock('../../ensureTrackStrips', () => ({
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [], hostedEffectActivations: [] })),
}));
vi.mock('../../transportControls/stopActiveRecording', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../transportControls/stopActiveRecording')>();
    return {
        stopActiveRecording: (...args: Parameters<typeof actual.stopActiveRecording>) =>
            useRealStopActiveRecording ? actual.stopActiveRecording(...args) : Promise.resolve(),
    };
});
vi.mock('../../scheduling/applyAutomation/applyAutomation', () => ({
    applyAutomation: vi.fn(() => new Set<string>()),
}));
vi.mock('../../scheduling/applyAutomation/applyVcaGains', () => ({ applyVcaGains: vi.fn() }));
vi.mock('../../evaluateFollowActions', () => ({
    evaluateFollowActions: () => ({ jumpToPosition: null, shouldStop: false }),
}));

type FixtureWorker = {
    onmessage: ((event: { data: unknown }) => void) | null;
    generation: number;
    started: boolean;
};
const workers: FixtureWorker[] = [];
let sequence = 0;

function deliverWorkerTick(): void {
    const received = performance.timeOrigin + performance.now();
    for (const worker of workers) {
        if (!worker.started) {
            continue;
        }
        worker.onmessage?.({
            data: {
                type: 'tick',
                generation: worker.generation,
                sequence: ++sequence,
                scheduledAtMs: received - 2,
                sentAtMs: received,
            },
        });
    }
}

function fullTrack(overrides: Record<string, unknown>) {
    return {
        id: 'track',
        name: 'Track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

function seedDesktopProject(options?: {
    position?: number;
    isLooping?: boolean;
    loopStart?: number;
    loopEnd?: number;
    countInEnabled?: boolean;
    countInBars?: number;
    armedAudio?: boolean;
    audioMonitoringOff?: boolean;
    dyingBeat?: number;
}): void {
    const position = options?.position ?? 0;
    const audioClips = [
        {
            id: 'click-clip',
            trackId: 'audio-track',
            name: 'Click 4ms',
            type: 'audio',
            muted: false,
            locked: false,
            color: '#00ff00',
            audioBufferId: 'pcm-click',
            startBeat: 0,
            endBeat: CLICK_CLIP_DURATION_BEATS,
            audioOffsetSeconds: 0,
            stretchMode: 'off',
            stretchRatio: 1,
            loopEnabled: false,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
        },
    ];
    const midiClips = [
        {
            id: 'midi-clip',
            trackId: 'midi-track',
            name: 'Beat 0 MIDI',
            type: 'midi',
            muted: false,
            locked: false,
            color: '#0000ff',
            startBeat: 0,
            endBeat: 1,
            loopEnabled: false,
            midiOffsetBeats: 0,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
        },
    ];
    const notesByClipId: Record<string, unknown[]> = {
        'midi-clip': [{ id: 'n-0', pitch: 60, startBeat: 0, duration: 0.1, velocity: 100, probability: 100 }],
    };
    if (options?.dyingBeat !== undefined) {
        audioClips.push({
            id: 'dying-click-clip',
            trackId: 'audio-track',
            name: 'Dying Click 4ms',
            type: 'audio',
            muted: false,
            locked: false,
            color: '#00ff00',
            audioBufferId: 'pcm-click',
            startBeat: options.dyingBeat,
            endBeat: options.dyingBeat + CLICK_CLIP_DURATION_BEATS,
            audioOffsetSeconds: 0,
            stretchMode: 'off',
            stretchRatio: 1,
            loopEnabled: false,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
        });
        midiClips.push({
            id: 'dying-midi-clip',
            trackId: 'midi-track',
            name: 'Dying MIDI',
            type: 'midi',
            muted: false,
            locked: false,
            color: '#0000ff',
            startBeat: options.dyingBeat,
            endBeat: options.dyingBeat + 0.05,
            loopEnabled: false,
            midiOffsetBeats: 0,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
        });
        notesByClipId['dying-midi-clip'] = [
            { id: 'n-dying', pitch: 64, startBeat: 0, duration: 0.04, velocity: 100, probability: 100 },
        ];
    }
    trackStoreState.value = {
        tracks: [
            fullTrack({
                id: 'audio-track',
                name: 'Click Track',
                kind: 'audio',
                armed: options?.armedAudio === true,
                ...(options?.audioMonitoringOff ? { inputMonitoring: 'off' } : {}),
                clips: audioClips,
            }),
            fullTrack({
                id: 'midi-track',
                name: 'MIDI Track',
                kind: 'midi',
                clips: midiClips,
            }),
        ],
    };
    midiStoreState.value = {
        notesByClipId,
        probabilitySeed: 1,
    };
    transportStoreState.value = {
        ...defaultTransportState,
        tempo: 120,
        playheadPosition: position,
        isPlaying: false,
        preRollEnabled: false,
        metronomeEnabled: true,
        metronomeVolume: 0.5,
        isLooping: options?.isLooping ?? false,
        loopStart: options?.loopStart ?? 0,
        loopEnd: options?.loopEnd ?? 4,
        countInEnabled: options?.countInEnabled ?? false,
        countInBars: options?.countInBars ?? 1,
    };
}

function expectClickClipStart(source: SourceStart, expectedStart: number): void {
    expect(source.start).toHaveBeenCalledTimes(1);
    const [when, offset, duration] = source.start.mock.calls[0]!;
    expect(when).toBeCloseTo(expectedStart, 12);
    expect(offset).toBe(0);
    expect(duration).toBeCloseTo(CLICK_CLIP_DURATION_SECONDS, 12);
}

describe('desktop start first window synchronization (#9048)', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        desktop.reset();
        transportSubscribers.clear();
        installFakeSourdawBridge();
        const audioEngine = await import('#/modules/AudioEngine/useCases');
        audioEngine.configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        audioEngine.configureOfflinePpqEndpointProjection({
            project: ({ startPpq, endPpq, sampleRate }) => {
                const startSamples = Math.round(startPpq * 0.5 * sampleRate);
                const endSamples = Math.round(endPpq * 0.5 * sampleRate);
                return {
                    startSamples,
                    endSamples,
                    durationSamples: endSamples - startSamples,
                    startSeconds: startSamples / sampleRate,
                    endSeconds: endSamples / sampleRate,
                    durationSeconds: (endSamples - startSamples) / sampleRate,
                };
            },
            resolveTempoAtBeat: () => 120,
        });
        fillAudioEngineToken({
            context: audioContextStub,
            beginAudioPreviewIntent: () => ({
                signal: new AbortController().signal,
                isCurrent: () => true,
                release: vi.fn(),
            }),
            setTransportInfo: (...args: unknown[]) => transportPublications.push(args),
            setNativeCarriedTracks: vi.fn((ids: ReadonlySet<string>) => carrierClaims.push([...ids])),
            setCueNativeOwned: vi.fn(),
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            updateDeviceBypass: vi.fn(),
        } as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        await audioEngine.stopNativeLiveGraphSession({ positionSeconds: 0 });
        if (seededClickBuffer) {
            audioBufferCache.remove('pcm-click');
            seededClickBuffer = false;
        }
        disposePlayheadScheduler();
        sources.length = 0;
        onFirstSource = null;
        notes.length = 0;
        clickEvents.length = 0;
        transportPublications.length = 0;
        workers.length = 0;
        sequence = 0;
        projectRoot.current = 'desktop-start-root';
        ctxTime.now = 8;
        vi.spyOn(performance, 'now').mockImplementation(() => ctxTime.now * 1000);
        playheadClockRef.beat = 0;
        playheadClockRef.audioTimeSeconds = 0;
        metronomeSchedulingState.lastBeat = -1;
        metronomeSchedulingState.firedClickTimes.clear();
        tempoMapStoreState.value = { changes: [] };
        takeStoreState.value = { lanes: [] };
        setGestureClockSource({ getAudioTimeSeconds: () => ctxTime.now, readNativeCursorBeats: () => null });
        scheduleNoteSpy.mockImplementation((_context, _destination, pitch, time) => {
            notes.push({ pitch, time, emittedAt: ctxTime.now });
            return {};
        });
        scheduleClickSpy.mockImplementation((time, isAccent, volume) => {
            clickEvents.push({ time, isAccent, volume, emittedAt: ctxTime.now });
        });
        seedDesktopProject();
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                generation = 0;
                started = false;
                constructor() {
                    workers.push(this);
                }
                postMessage(data: { type: string; generation?: number }): void {
                    if (data.type === 'start') {
                        this.generation = data.generation ?? 0;
                        this.started = true;
                    }
                }
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
            }
        );
    });

    afterEach(async () => {
        vi.useRealTimers();
        await stopPlayback();
        await recordingLifecycle.waitUntilRecordingClosed();
        const audioEngine = await import('#/modules/AudioEngine/useCases');
        await audioEngine.stopNativeLiveGraphSession({ positionSeconds: 0 });
        if (seededClickBuffer) {
            audioBufferCache.remove('pcm-click');
            seededClickBuffer = false;
        }
        disposePlayheadScheduler();
        restoreSourdawBridge();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([26, 133])(
        'emits beat-0 clip, metronome accent, and MIDI at a future anchor BEFORE the Worker first tick (+%i ms delay)',
        async (workerDelayMs) => {
            const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();
            const emitTime = ctxTime.now;
            const expectedAnchor = emitTime + 0.1;

            await startPlayback(onRoll);

            // First window emitted BEFORE any Worker tick arrives.
            expect(onRoll).toHaveBeenCalledExactlyOnceWith(expectedAnchor, 0);
            expect(sources).toHaveLength(1);
            expectClickClipStart(sources[0]!, expectedAnchor);
            expect(clickEvents[0]).toMatchObject({
                time: expectedAnchor,
                isAccent: true,
                volume: 0.5,
            });
            expect(clickEvents[0]!.time).toBeGreaterThan(clickEvents[0]!.emittedAt);
            expect(notes).toHaveLength(1);
            expect(Math.round(notes[0]!.time * SAMPLE_RATE)).toBe(Math.round(expectedAnchor * SAMPLE_RATE));

            // Deliver the delayed Worker first tick and confirm beat 0 is never duplicated.
            ctxTime.now = emitTime + workerDelayMs / 1000;
            deliverWorkerTick();
            await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));

            expect(sources).toHaveLength(1);
            expect(notes).toHaveLength(1);
            expect(clickEvents.filter((event) => event.time === expectedAnchor)).toHaveLength(1);
            expect(playheadClockRef.beat > 0).toBe(workerDelayMs === 133);
        }
    );

    it('preserves beat-1 metronome click and 4 ms clip after a 1-bar count-in under a 50 ms Worker tick delay', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const firstSource = Promise.withResolvers<void>();
        onFirstSource = () => firstSource.resolve();
        seedDesktopProject({ countInEnabled: true, countInBars: 1, armedAudio: true });
        toggleRecording();

        // 4 count-in clicks at 120 BPM (0.5 s apart)
        expect(clickEvents).toHaveLength(4);
        expect(clickEvents.map((event) => event.time)).toEqual([8, 8.5, 9, 9.5]);
        clickEvents.length = 0;

        // Advance to the count-in boundary (t = 10.0 s) where startPlayback fires on desktop.
        ctxTime.now = 10;
        await vi.advanceTimersByTimeAsync(2000);
        await firstSource.promise;

        const expectedAnchor = 10.1;
        expect(workers[0]?.started).toBe(true);
        expectClickClipStart(sources[0]!, expectedAnchor);
        expect(clickEvents[0]).toMatchObject({ time: expectedAnchor, isAccent: true, volume: 0.5 });
        expect(clickEvents[0]!.time).toBeGreaterThan(clickEvents[0]!.emittedAt);
        expect(notes).toHaveLength(1);
        expect(Math.round(notes[0]!.time * SAMPLE_RATE)).toBe(Math.round(expectedAnchor * SAMPLE_RATE));

        // Delay Worker's first tick by 50 ms and confirm no duplicate beat-0 emission.
        ctxTime.now = 10.05;
        deliverWorkerTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(schedulerSession.tickInFlight).toBe(false);
        expect(sources).toHaveLength(1);
        expect(clickEvents.filter((event) => event.time === expectedAnchor)).toHaveLength(1);

        // Complete the shared-anchor wait so the native roll finishes before advancing further.
        ctxTime.now = 10.1;
        await vi.advanceTimersByTimeAsync(100);
        expect(desktop.rollCalls).toHaveLength(1);
        expect(desktop.rollCalls[0]!.contextTime).toBeGreaterThanOrEqual(10.1);
        expect(desktop.rollCalls[0]!.command).toEqual({
            kind: 'set-transport',
            playing: true,
            positionSeconds: 0,
            locate: false,
        });

        // Deliver a second tick past anchor and confirm beat advances with no duplicate beat-1 click or clip.
        ctxTime.now = 10.15;
        deliverWorkerTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(schedulerSession.tickInFlight).toBe(false);
        expect(playheadClockRef.beat).toBeGreaterThan(0);
        expect(sources).toHaveLength(1);
        expect(clickEvents.filter((event) => event.time === expectedAnchor)).toHaveLength(1);
    });

    it.each(['none', 'count-in', 'topology', 'record-off', 'late-map'] as const)(
        'checks warm stopped count-in maps with tempo edit=%s (#9506)',
        async (editWhen) => {
            vi.stubGlobal('indexedDB', indexedDB);
            vi.stubGlobal('IDBKeyRange', IDBKeyRange);
            const { cacheAudioBuffer } = await import('#/modules/AudioEngine/useCases');
            cacheAudioBuffer({ buffer: clickBuffer, bufferId: 'pcm-click' });
            seededClickBuffer = true;
            const editTempo = editWhen === 'count-in' || editWhen === 'topology';
            const editMap = () => {
                tempoMapStoreState.value = {
                    changes: [{ id: 'count-in-tempo', beat: 0, tempo: 100, curve: 'instant' }],
                };
            };
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            seedDesktopProject({ countInEnabled: true, countInBars: 1, armedAudio: true, audioMonitoringOff: true });
            desktop.onPosition = () => {
                const lastTransport = desktop.wireCommands.findLast(({ command }) => command.kind === 'set-transport');
                return {
                    engineIncarnation: lastTransport ? 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:0' : null,
                    running: lastTransport !== undefined,
                    playing: lastTransport?.command.playing === true,
                    positionSeconds: lastTransport?.command.positionSeconds ?? 0,
                    playheadFrame: Math.round(Number(lastTransport?.command.positionSeconds ?? 0) * SAMPLE_RATE),
                    loopWraps: 0,
                    batchesApplied: desktop.batchSeq,
                    tempo: 120,
                    timeSigNum: 4,
                    timeSigDenom: 4,
                };
            };

            const warmSource = Promise.withResolvers<void>();
            onFirstSource = () => warmSource.resolve();
            const warm = startPlayback();
            await warmSource.promise;
            ctxTime.now = sources[0]!.start.mock.calls[0]![0];
            await vi.advanceTimersByTimeAsync(101);
            await warm;
            const beforeStopFence = desktop.batchSeq;
            const stopSent = Promise.withResolvers<void>();
            desktop.onApply = (batch) => {
                const commands = batch.commands;
                if (
                    Array.isArray(commands) &&
                    commands.some(
                        (command: unknown) =>
                            typeof command === 'object' &&
                            command !== null &&
                            'kind' in command &&
                            command.kind === 'set-transport' &&
                            'playing' in command &&
                            command.playing === false
                    )
                ) {
                    stopSent.resolve();
                }
            };
            await stopPlayback();
            await stopSent.promise;
            await vi.advanceTimersByTimeAsync(0);
            desktop.onApply = null;
            const stoppedPosition = desktop.onPosition();
            expect(stoppedPosition).toMatchObject({
                engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:0',
                playing: false,
            });
            expect(Number(stoppedPosition.batchesApplied)).toBeGreaterThan(beforeStopFence);
            expect(desktop.rollCalls).toHaveLength(1);

            sources.length = 0;
            notes.length = 0;
            clickEvents.length = 0;
            desktop.rollCalls.length = 0;
            carrierClaims.length = 0;
            const firstWireCommand = desktop.wireCommands.length;
            const maps: unknown[] = [];
            const deferred = Promise.withResolvers<void>();
            const firstSource = Promise.withResolvers<void>();
            const rollSent = Promise.withResolvers<void>();
            onFirstSource = () => firstSource.resolve();
            desktop.onSetMaps = async (request) => {
                maps.push(request);
                await deferred.promise;
            };
            desktop.onRollSent = () => rollSent.resolve();
            if (editWhen === 'topology') {
                desktop.onApply = (batch) => {
                    const warm = batch.warmTransport;
                    if (typeof warm === 'object' && warm !== null && 'kind' in warm && warm.kind === 'claim') {
                        editMap();
                    }
                };
            }

            try {
                toggleRecording();
                expect(clickEvents).toHaveLength(4);
                const boundary = clickEvents[3]!.time + 0.5;
                const { startAudioRecording } = await import('#/modules/AudioEngine/useCases');
                expect(startAudioRecording).not.toHaveBeenCalled();
                ctxTime.now = boundary - 1;
                await vi.advanceTimersByTimeAsync(1000);
                if (editWhen === 'count-in') {
                    editMap();
                }
                expect(sources).toHaveLength(0);
                expect(desktop.rollCalls).toHaveLength(0);
                expect(startAudioRecording).not.toHaveBeenCalled();

                ctxTime.now = boundary;
                await vi.advanceTimersByTimeAsync(1000);
                ctxTime.now = boundary + 0.08;
                await vi.advanceTimersByTimeAsync(80);
                deferred.resolve();
                await firstSource.promise;
                const anchor = sources[0]!.start.mock.calls[0]![0];
                if (editTempo) {
                    expect(sources[0]!.start).toHaveBeenCalledOnce();
                    const [when, offset, duration] = sources[0]!.start.mock.calls[0]!;
                    expect(when).toBeCloseTo(anchor, 12);
                    expect(offset).toBe(0);
                    expect(duration).toBeGreaterThan(0);
                } else {
                    expectClickClipStart(sources[0]!, anchor);
                }
                expect(notes).toHaveLength(1);
                expect(Math.round(notes[0]!.time * SAMPLE_RATE)).toBe(Math.round(anchor * SAMPLE_RATE));
                expect(clickEvents.some((event) => event.time === anchor && event.isAccent)).toBe(true);
                expect(desktop.rollCalls).toHaveLength(0);

                const { stopAudioRecording } = await import('#/modules/AudioEngine/useCases');
                expect(carrierClaims.filter((ids) => ids.length > 0)).toHaveLength(0);
                if (editWhen === 'record-off') {
                    // Record-off during the shared anchor must leave this Play's
                    // already admitted programme and transport lease intact.
                    useRealStopActiveRecording = true;
                    toggleRecording();
                    await vi.advanceTimersByTimeAsync(0);
                    expect(stopAudioRecording).toHaveBeenCalledOnce();
                    expect(transportStoreState.value?.isPlaying).toBe(true);
                    expect(transportStoreState.value?.isRecording).toBe(false);
                }
                if (editWhen === 'late-map') {
                    await vi.advanceTimersByTimeAsync(0);
                    editMap();
                }
                ctxTime.now = anchor;
                await vi.advanceTimersByTimeAsync(101);
                const programmedClips = desktop.wireCommands
                    .slice(firstWireCommand)
                    .filter(
                        ({ command }) =>
                            command.kind === 'schedule-clip' &&
                            typeof command.playback === 'object' &&
                            command.playback !== null &&
                            'source' in command.playback &&
                            typeof command.playback.source === 'object' &&
                            command.playback.source !== null &&
                            'sourceId' in command.playback.source &&
                            command.playback.source.sourceId === 'pcm-click'
                    );
                // The native topology is parked in every case, including the
                // browser fallback. Its clip must be backed by real cached PCM.
                expect(programmedClips).toHaveLength(1);
                if (editWhen === 'topology' || editWhen === 'late-map') {
                    // The changed projection stays on the browser carrier.
                    // Its recording admission and first programme are not repeated.
                    expect(desktop.rollCalls).toHaveLength(0);
                    expect(maps).toHaveLength(0);
                    expect(desktop.warmRequests).toHaveLength(1);
                    expect(desktop.warmRequests[0]).toMatchObject({ kind: 'claim' });
                    expect(startAudioRecording).toHaveBeenCalledOnce();
                    expect(stopAudioRecording).not.toHaveBeenCalled();
                    expect(carrierClaims.filter((ids) => ids.length > 0)).toHaveLength(0);
                    expect(transportStoreState.value?.isPlaying).toBe(true);
                    expect(transportStoreState.value?.isRecording).toBe(true);
                    expect(sources).toHaveLength(1);
                    expect(notes).toHaveLength(1);
                    return;
                }
                await rollSent.promise;
                expect(desktop.rollCalls).toHaveLength(1);
                const roll = desktop.rollCalls[0]!;
                expect(roll.command).toEqual({
                    kind: 'set-transport',
                    playing: true,
                    positionSeconds: 0,
                    locate: false,
                });
                expect(startAudioRecording).toHaveBeenCalledOnce();
                if (editWhen === 'none' || editWhen === 'record-off') {
                    expect(carrierClaims.filter((ids) => ids.length > 0)).toEqual([
                        expect.arrayContaining(['audio-track']),
                    ]);
                }
                if (editWhen === 'record-off') {
                    expect(stopAudioRecording).toHaveBeenCalledOnce();
                    expect(transportStoreState.value?.isPlaying).toBe(true);
                    expect(sources).toHaveLength(1);
                    expect(notes).toHaveLength(1);
                }
                const injectedDelaySeconds = 0.08;
                const expectedDelay = editTempo ? injectedDelaySeconds : 0;
                const expectedFrame = Math.round((boundary + SCHEDULE_AHEAD_SECONDS + expectedDelay) * SAMPLE_RATE);
                const actualFrame = Math.round(roll.contextTime * SAMPLE_RATE);
                expect(
                    Math.abs(actualFrame - expectedFrame),
                    'roll error after count-in scheduling lead in frames'
                ).toBeLessThanOrEqual(512);
                expect(desktop.warmRequests).toHaveLength(editTempo ? 1 : 2);
                expect(desktop.warmRequests[0]).toMatchObject({ kind: 'claim' });
                if (!editTempo) {
                    expect(desktop.warmRequests[1]).toMatchObject({
                        kind: 'consume',
                        receipt: {
                            engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:0',
                        },
                    });
                }
                if (editTempo) {
                    expect(maps).toHaveLength(1);
                    expect(maps[0]).toMatchObject({
                        tempo: [{ startSeconds: 0, beatsPerMinute: editWhen === 'count-in' ? 100 : 120 }],
                    });
                } else {
                    expect(maps).toHaveLength(0);
                }
            } finally {
                useRealStopActiveRecording = false;
                deferred.resolve();
                desktop.onApply = null;
                tempoMapStoreState.value = { changes: [] };
            }
        }
    );

    it('synchronizes real startNativeLiveGraphSession roll at ctx.currentTime >= T_start with locate: false', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const mapsEntered = Promise.withResolvers<void>();
        const mapsDeferred = Promise.withResolvers<void>();
        const firstSource = Promise.withResolvers<void>();
        onFirstSource = () => firstSource.resolve();
        desktop.onSetMaps = () => {
            mapsEntered.resolve();
            return mapsDeferred.promise;
        };

        const starting = startPlayback();
        try {
            await mapsEntered.promise;

            // While parked setup runs, Web Audio has not emitted yet.
            expect(sources).toHaveLength(0);
            expect(notes).toHaveLength(0);
            expect(clickEvents).toHaveLength(0);
            expect(desktop.rollCalls).toHaveLength(0);

            // Release maps install -> beforeRoll emits Web Audio at 8.1 and waits until ctx.currentTime reaches 8.1.
            mapsDeferred.resolve();
            await firstSource.promise;
            expectClickClipStart(sources[0]!, 8.1);
            expect(desktop.rollCalls).toHaveLength(0);

            // Advance audio clock and timers to the shared anchor.
            ctxTime.now = 8.1;
            await vi.advanceTimersByTimeAsync(100);
            await starting;

            expect(desktop.rollCalls).toHaveLength(1);
            expect(desktop.rollCalls[0]!.contextTime).toBeGreaterThanOrEqual(8.1);
            expect(desktop.rollCalls[0]!.command).toEqual({
                kind: 'set-transport',
                playing: true,
                positionSeconds: 0,
                locate: false,
            });
        } finally {
            mapsDeferred.resolve();
            await starting;
        }
    });

    it('completes beforeRoll without hanging when AudioContext.currentTime is frozen (suspended)', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const firstSource = Promise.withResolvers<void>();
        onFirstSource = () => firstSource.resolve();

        const starting = startPlayback();
        await firstSource.promise;
        expect(desktop.rollCalls).toHaveLength(0);

        // Keep ctxTime.now frozen at 8.0 while wall-clock timers advance past the 100 ms lead.
        await vi.advanceTimersByTimeAsync(100);
        await starting;

        expect(desktop.rollCalls).toHaveLength(1);
        expect(desktop.rollCalls[0]!.command).toEqual({
            kind: 'set-transport',
            playing: true,
            positionSeconds: 0,
            locate: false,
        });
    });

    it('emits at cap+0.1 on 250 ms hold cap expiry and locates late native roll forward from anchor', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const mapsDeferred = Promise.withResolvers<void>();
        const firstSource = Promise.withResolvers<void>();
        const rollSent = Promise.withResolvers<void>();
        onFirstSource = () => firstSource.resolve();
        desktop.onSetMaps = () => mapsDeferred.promise;
        desktop.onRollSent = () => rollSent.resolve();

        const starting = startPlayback();
        try {
            await vi.advanceTimersByTimeAsync(249);
            expect(sources).toHaveLength(0);

            await vi.advanceTimersByTimeAsync(1);
            await firstSource.promise;
            expectClickClipStart(sources[0]!, 8.1);

            // Native wakes late at 8.15 (50 ms after anchor 8.1) and must locate to 0.05 s.
            ctxTime.now = 8.15;
            mapsDeferred.resolve();
            await starting;
            await rollSent.promise;

            expect(desktop.rollCalls).toHaveLength(1);
            expect(desktop.rollCalls[0]!.command).toEqual({
                kind: 'set-transport',
                playing: true,
                positionSeconds: expect.closeTo(0.05, 6),
            });
        } finally {
            mapsDeferred.resolve();
            await starting;
        }
    });

    it('cancels waitForSharedAnchor immediately on stop without rolling native', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const firstSource = Promise.withResolvers<void>();
        onFirstSource = () => firstSource.resolve();

        const starting = startPlayback();
        await firstSource.promise;
        expect(desktop.rollCalls).toHaveLength(0);

        await stopPlayback();
        await starting;

        expect(desktop.rollCalls).toHaveLength(0);
    });

    it('converges onto the shared anchor when AudioContext resumes late during the lead', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const firstSource = Promise.withResolvers<void>();
        onFirstSource = () => firstSource.resolve();

        const starting = startPlayback();
        await firstSource.promise;
        expect(desktop.rollCalls).toHaveLength(0);

        // Context stays frozen at 8.0 for 80 ms, then resumes and reaches 8.02 at +100 ms.
        await vi.advanceTimersByTimeAsync(80);
        expect(desktop.rollCalls).toHaveLength(0);

        ctxTime.now = 8.02;
        await vi.advanceTimersByTimeAsync(20);
        expect(desktop.rollCalls).toHaveLength(0);

        // Context reaches 8.10 over the next ~80 ms; native rolls right on anchor with locate: false.
        ctxTime.now = 8.1;
        await vi.advanceTimersByTimeAsync(81);
        await starting;

        expect(desktop.rollCalls).toHaveLength(1);
        expect(desktop.rollCalls[0]!.contextTime).toBeGreaterThanOrEqual(8.1);
        expect(desktop.rollCalls[0]!.command).toEqual({
            kind: 'set-transport',
            playing: true,
            positionSeconds: 0,
            locate: false,
        });
    });

    it('waits until anchor and rolls without locating when slow native catches up before anchor after hold cap', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const mapsDeferred = Promise.withResolvers<void>();
        const firstSource = Promise.withResolvers<void>();
        const rollSent = Promise.withResolvers<void>();
        onFirstSource = () => firstSource.resolve();
        desktop.onSetMaps = () => mapsDeferred.promise;
        desktop.onRollSent = () => rollSent.resolve();

        const starting = startPlayback();
        try {
            await vi.advanceTimersByTimeAsync(250);
            await firstSource.promise;
            expectClickClipStart(sources[0]!, 8.1);

            // Native catches up at 8.05 (50 ms before anchor 8.1).
            ctxTime.now = 8.05;
            mapsDeferred.resolve();
            await vi.advanceTimersByTimeAsync(0);
            expect(desktop.rollCalls).toHaveLength(0);

            ctxTime.now = 8.1;
            await vi.advanceTimersByTimeAsync(50);
            await starting;
            await rollSent.promise;

            expect(desktop.rollCalls).toHaveLength(1);
            expect(desktop.rollCalls[0]!.contextTime).toBeGreaterThanOrEqual(8.1);
            expect(desktop.rollCalls[0]!.command).toEqual({
                kind: 'set-transport',
                playing: true,
                positionSeconds: 0,
                locate: false,
            });
        } finally {
            mapsDeferred.resolve();
            await starting;
        }
    });

    it.each(['stop', 'project switch'] as const)(
        'emits zero audio, MIDI, or clicks and does not roll native after %s during the native hold',
        async (reason) => {
            const mapsEntered = Promise.withResolvers<void>();
            const mapsDeferred = Promise.withResolvers<void>();
            desktop.onSetMaps = () => {
                mapsEntered.resolve();
                return mapsDeferred.promise;
            };

            const starting = startPlayback();
            try {
                await mapsEntered.promise;

                if (reason === 'stop') {
                    await stopPlayback();
                } else {
                    projectRoot.current = 'replacement-root';
                }

                mapsDeferred.resolve();
                await starting;

                expect(sources).toHaveLength(0);
                expect(notes).toHaveLength(0);
                expect(clickEvents).toHaveLength(0);
                expect(desktop.rollCalls).toHaveLength(0);
            } finally {
                mapsDeferred.resolve();
                await starting;
            }
        }
    );

    it('emits both dying and incoming loop seam passes anchored at T_start on desktop start', async () => {
        seedDesktopProject({ position: 3.9, isLooping: true, loopStart: 0, loopEnd: 4, dyingBeat: 3.9 });
        playheadClockRef.beat = 3.9;
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();

        await startPlayback(onRoll);

        expect(onRoll).toHaveBeenCalledExactlyOnceWith(8.1, 3.9);
        // Dying pass at beat 3.9 starts at 8.1 s; 0.1 beat later (8.15 s) incoming pass starts at beat 0.
        expect(sources).toHaveLength(2);
        expectClickClipStart(sources[0]!, 8.1);
        expectClickClipStart(sources[1]!, 8.15);
        expect(notes).toHaveLength(2);
        expect(notes.map((note) => Math.round(note.time * SAMPLE_RATE))).toEqual([
            Math.round(8.1 * SAMPLE_RATE),
            Math.round(8.15 * SAMPLE_RATE),
        ]);
    });
});
