import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';

import { defaultTransportState } from '../../../models/TransportState';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { disposePlayheadScheduler } from '../../playheadScheduler/disposePlayheadScheduler';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';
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
    ownerSeq: 0,
    leaseSeq: 0,
    owners: new Set<string>(),
    leases: new Map<string, string>(),
    materials: new Set<string>(),
    onSetMaps: null as null | ((maps: unknown) => Promise<void> | void),
    onApply: null as null | ((batch: Record<string, unknown>) => Promise<void> | void),
    onRollSent: null as null | (() => void),
    replyForApply: null as null | ((batch: Record<string, unknown>) => unknown),
    afterApply: null as null | ((batch: Record<string, unknown>, fence: number) => void),
    reset() {
        this.offered = true;
        this.wireCommands = [];
        this.rollCalls = [];
        this.batchSeq = 0;
        this.owners.clear();
        this.leases.clear();
        this.materials.clear();
        this.onSetMaps = null;
        this.onApply = null;
        this.onRollSent = null;
        this.replyForApply = null;
        this.afterApply = null;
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
        return {
            sampleRate: SAMPLE_RATE,
            tempoSegments: 1,
            timeSignatureSegments: 1,
            loopEnabled: maps?.loopRegion?.enabled === true,
            admittedBatch: ++desktop.batchSeq,
        };
    }
    if (command === 'engine_transport_position') {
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
        const reply = desktop.replyForApply?.(batch);
        if (reply !== undefined) {
            return reply;
        }
        const commands = (batch.commands as Array<Record<string, unknown>> | undefined) ?? [];
        const maps = commands.find((entry) => entry.kind === 'set-transport-maps');
        for (const entry of commands) {
            const record = { contextTime: ctxTime.now, command: entry };
            desktop.wireCommands.push(record);
            if (entry.kind === 'set-transport' && entry.playing === true) {
                desktop.rollCalls.push(record);
                desktop.onRollSent?.();
            }
        }
        const admittedBatch = ++desktop.batchSeq;
        desktop.afterApply?.(batch, admittedBatch);
        const response: Record<string, unknown> = {
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
            admittedBatch,
        };
        if (maps) {
            response.loopEnabled = false;
        }
        return response;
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
let onFirstSource: (() => void) | null = null;
let ownsCountInCache = false;
let useRealStopActiveRecording = false;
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
        prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
        armPreparedAudioRecordingStart: vi.fn(() => true),
        releasePreparedAudioRecording: vi.fn(),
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
    monitoringOff?: boolean;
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
                inputMonitoring: options?.monitoringOff ? 'off' : 'auto',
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
            setNativeCarriedTracks: vi.fn(),
            setCueNativeOwned: vi.fn(),
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            updateDeviceBypass: vi.fn(),
        } as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        await audioEngine.stopNativeLiveGraphSession({ positionSeconds: 0 });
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
        try {
            vi.useRealTimers();
            await stopPlayback();
            await recordingLifecycle.waitUntilRecordingClosed();
            const audioEngine = await import('#/modules/AudioEngine/useCases');
            await audioEngine.stopNativeLiveGraphSession({ positionSeconds: 0 });
            if (ownsCountInCache) {
                const { audioBufferCache } = await import('#/modules/AudioEngine/stores');
                audioBufferCache.remove('pcm-click');
            }
            disposePlayheadScheduler();
        } finally {
            ownsCountInCache = false;
            useRealStopActiveRecording = false;
            restoreSourdawBridge();
            vi.unstubAllGlobals();
            vi.restoreAllMocks();
        }
    });

    async function cacheCountInPcm(): Promise<void> {
        vi.stubGlobal('indexedDB', indexedDB);
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        useRealStopActiveRecording = true;
        const audioEngine = await import('#/modules/AudioEngine/useCases');
        audioEngine.cacheAudioBuffer({ buffer: clickBuffer, bufferId: 'pcm-click' });
        ownsCountInCache = true;
    }

    function expectNativeCountInClip(): void {
        const clips = desktop.wireCommands.filter(({ command }) => command.kind === 'schedule-clip');
        expect(clips).toHaveLength(1);
        const playback = clips[0]?.command.playback;
        expect(playback).toMatchObject({ source: { sourceId: 'pcm-click' } });
    }

    it('combines parked maps with the count-in topology while retaining the ordinary cold path', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const audioEngine = await import('#/modules/AudioEngine/useCases');
        await cacheCountInPcm();
        const submissions: string[] = [];
        const bridgeSeconds = 0.025;
        const mapSeconds = 0.08;
        let firstSourceAt = 0;
        const captureStarts = vi.mocked(audioEngine.startAudioRecording);
        function modelSubmission(kind: string, maps: boolean): void {
            submissions.push(kind);
            ctxTime.now += bridgeSeconds + (maps ? mapSeconds : 0);
        }
        desktop.onApply = (batch) => {
            const commands = (batch.commands as Array<Record<string, unknown>> | undefined) ?? [];
            const maps = commands.some((command) => command.kind === 'set-transport-maps');
            const roll = commands.some((command) => command.kind === 'set-transport' && command.playing === true);
            if (batch.replaceTopology) {
                modelSubmission(maps ? 'topology+maps' : 'topology', maps);
            } else if (roll) {
                modelSubmission('roll', maps);
            }
        };
        desktop.onSetMaps = () => modelSubmission('maps', true);

        async function runCountIn(afterRecordingStop?: () => Promise<void>): Promise<{
            elapsed: number;
            submissions: string[];
        }> {
            submissions.length = 0;
            sources.length = 0;
            notes.length = 0;
            clickEvents.length = 0;
            desktop.rollCalls.length = 0;
            desktop.wireCommands.length = 0;
            captureStarts.mockClear();
            seedDesktopProject({ countInEnabled: true, countInBars: 1, armedAudio: true, monitoringOff: true });
            onFirstSource = () => {
                firstSourceAt = ctxTime.now;
            };
            toggleRecording();
            expect(clickEvents).toHaveLength(4);
            expect(sources).toHaveLength(0);
            const boundary = clickEvents[0]!.time + 2;
            ctxTime.now = boundary;
            await vi.advanceTimersByTimeAsync(2000);
            expect(sources).toHaveLength(1);
            expect(captureStarts).toHaveBeenCalledTimes(1);
            const anchor = sources[0]?.start.mock.calls[0]?.[0];
            expect(anchor).toBeDefined();
            if (anchor === undefined) {
                throw new Error('The first programme source did not start');
            }
            expectClickClipStart(sources[0]!, firstSourceAt + 0.1);
            expectNativeCountInClip();
            const elapsed = firstSourceAt - boundary;
            ctxTime.now = anchor;
            await vi.advanceTimersByTimeAsync(150);
            expect(desktop.rollCalls).toHaveLength(1);
            expect(sources).toHaveLength(1);
            toggleRecording();
            await recordingLifecycle.waitUntilRecordingClosed();
            const startupSubmissions = [...submissions];
            await afterRecordingStop?.();
            await stopPlayback();
            const parked = await audioEngine.stopNativeLiveGraphSession({ positionSeconds: 0 });
            expect(parked.outcome).toBe('stopped');
            expect(
                desktop.wireCommands.findLast(({ command }) => command.kind === 'set-transport')?.command.playing
            ).toBe(false);
            return { elapsed, submissions: startupSubmissions };
        }

        const cold = await runCountIn();
        const warm = await runCountIn(async () => {
            if (transportStoreState.value) {
                transportStoreState.value = { ...transportStoreState.value, tempo: 100 };
            }
            const repositioned = await audioEngine.repositionNativeLiveGraphSession({ positionSeconds: 0.5 });
            expect(repositioned.outcome).toBe('repositioned');
            expect(desktop.rollCalls).toHaveLength(2);
            expect(desktop.rollCalls[1]?.command).toMatchObject({ playing: true, positionSeconds: 0.5 });
        });
        expect(cold.submissions).toEqual(['topology', 'maps', 'roll']);
        expect(warm.submissions).toEqual(['topology+maps', 'roll']);
        expect(cold.elapsed - warm.elapsed).toBeCloseTo(bridgeSeconds, 6);
    });

    async function setupCombinedCountInScenario(options?: {
        disposeBeforeCountIn?: boolean;
        onFirstSource?: () => void;
        replyForApply?: (batch: Record<string, unknown>) => unknown;
        afterApply?: (batch: Record<string, unknown>, fence: number) => void;
    }) {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const audioEngine = await import('#/modules/AudioEngine/useCases');
        const captureStarts = vi.mocked(audioEngine.startAudioRecording);
        const captureStops = vi.mocked(audioEngine.stopAudioRecording);
        await cacheCountInPcm();
        const warming = startPlayback();
        await vi.advanceTimersByTimeAsync(0);
        ctxTime.now += 0.1;
        await vi.advanceTimersByTimeAsync(100);
        await warming;
        await stopPlayback();
        const parked = await audioEngine.stopNativeLiveGraphSession({ positionSeconds: 0 });
        expect(parked.outcome).toBe('stopped');
        expect(desktop.wireCommands.findLast(({ command }) => command.kind === 'set-transport')?.command.playing).toBe(
            false
        );

        sources.length = 0;
        notes.length = 0;
        clickEvents.length = 0;
        desktop.rollCalls.length = 0;
        desktop.wireCommands.length = 0;
        captureStarts.mockClear();
        captureStops.mockClear();
        const requests: string[] = [];
        desktop.onApply = (batch) => {
            const commands = (batch.commands as Array<Record<string, unknown>> | undefined) ?? [];
            if (batch.replaceTopology) {
                const hasMaps = commands.some((c) => c.kind === 'set-transport-maps');
                requests.push(hasMaps ? 'combined' : 'topology');
            }
        };
        desktop.onSetMaps = () => {
            requests.push('maps');
        };
        desktop.replyForApply = options?.replyForApply ?? null;
        desktop.afterApply = options?.afterApply ?? null;

        seedDesktopProject({ countInEnabled: true, countInBars: 1, armedAudio: true, monitoringOff: true });
        if (options?.disposeBeforeCountIn) {
            disposePlayheadScheduler();
        }
        const workerCount = workers.length;
        let emittedAt = 0;
        onFirstSource = () => {
            emittedAt = ctxTime.now;
            options?.onFirstSource?.();
        };
        toggleRecording();
        expect(clickEvents).toHaveLength(4);
        const boundary = clickEvents[0]!.time + 2;
        ctxTime.now = boundary;
        await vi.advanceTimersByTimeAsync(2000);
        return { emittedAt, requests, workerCount, captureStarts, captureStops };
    }

    it('keeps count-in ownership coherent after a combined rejected', async () => {
        const { emittedAt, requests, captureStarts, captureStops } = await setupCombinedCountInScenario({
            replyForApply: (batch) => {
                const commands = (batch.commands as Array<Record<string, unknown>> | undefined) ?? [];
                const combined = batch.replaceTopology && commands.some((c) => c.kind === 'set-transport-maps');
                if (combined) {
                    return { acceptance: 'rejected', reason: 'not admitted' };
                }
                return undefined;
            },
        });
        expect(requests).toEqual(['combined', 'topology', 'maps']);
        expect(sources).toHaveLength(1);
        expectClickClipStart(sources[0]!, emittedAt + 0.1);
        expectNativeCountInClip();
        const anchor = sources[0]?.start.mock.calls[0]?.[0];
        if (anchor === undefined) {
            throw new Error('The fallback programme did not start');
        }
        ctxTime.now = anchor;
        await vi.advanceTimersByTimeAsync(150);
        expect(desktop.rollCalls).toHaveLength(1);
        expect(captureStarts).toHaveBeenCalledTimes(1);
        expect(captureStops).not.toHaveBeenCalled();
    });

    it('keeps count-in ownership coherent after a combined unknown', async () => {
        let committedFence: number | undefined;
        const { emittedAt, requests, captureStarts, captureStops } = await setupCombinedCountInScenario({
            afterApply: (batch, fence) => {
                const commands = (batch.commands as Array<Record<string, unknown>> | undefined) ?? [];
                if (batch.replaceTopology && commands.some((c) => c.kind === 'set-transport-maps')) {
                    committedFence = fence;
                    throw new Error('bridge reply lost after parked commit');
                }
            },
        });
        expect(requests).toEqual(['combined']);
        expect(committedFence).toBeDefined();
        expect(desktop.batchSeq).toBeGreaterThanOrEqual(committedFence!);
        expect(desktop.wireCommands.some(({ command }) => command.kind === 'set-transport-maps')).toBe(true);
        expect(sources).toHaveLength(1);
        expectClickClipStart(sources[0]!, emittedAt + 0.1);
        ctxTime.now = emittedAt + 0.1;
        await vi.advanceTimersByTimeAsync(150);
        expect(sources).toHaveLength(1);
        expect(desktop.rollCalls).toHaveLength(0);
        expect(captureStarts).toHaveBeenCalledTimes(1);
        expect(captureStops).not.toHaveBeenCalled();
    });

    it('keeps count-in ownership coherent after a combined cancel', async () => {
        try {
            const { emittedAt, requests, captureStarts, captureStops } = await setupCombinedCountInScenario({
                onFirstSource: () => {
                    projectRoot.current = 'replacement-root';
                },
            });
            expect(requests).toEqual(['combined']);
            expect(sources).toHaveLength(1);
            expectClickClipStart(sources[0]!, emittedAt + 0.1);
            expectNativeCountInClip();
            ctxTime.now = emittedAt + 0.1;
            await vi.advanceTimersByTimeAsync(150);
            expect(sources).toHaveLength(1);
            expect(desktop.rollCalls).toHaveLength(0);
            expect(captureStarts).toHaveBeenCalledTimes(1);
            expect(captureStops).not.toHaveBeenCalled();
        } finally {
            projectRoot.current = 'desktop-start-root';
        }
    });

    it('keeps count-in ownership coherent after a combined tempo', async () => {
        const { emittedAt, requests, workerCount, captureStarts, captureStops } = await setupCombinedCountInScenario({
            disposeBeforeCountIn: true,
        });
        expect(workers.slice(workerCount).some((worker) => worker.started)).toBe(true);
        expect(sources).toHaveLength(1);
        expectClickClipStart(sources[0]!, emittedAt + 0.1);
        expect(captureStarts).toHaveBeenCalledTimes(1);
        expect(captureStops).not.toHaveBeenCalled();
        expect(desktop.rollCalls).toHaveLength(0);
        if (!transportStoreState.value) {
            throw new Error('The count-in transport is missing');
        }
        const notice = vi.spyOn(await import('#/utils/Notification/notifyUser'), 'notifyUser');
        notice.mockClear();
        try {
            transportStoreState.value = { ...transportStoreState.value, tempo: 100 };
            expect(requests).toEqual(['combined']);
            expect(sources).toHaveLength(1);
            expectClickClipStart(sources[0]!, emittedAt + 0.1);
            expectNativeCountInClip();
            ctxTime.now = emittedAt + 0.1;
            await vi.advanceTimersByTimeAsync(150);
            expect(sources).toHaveLength(1);
            expect(desktop.rollCalls).toHaveLength(0);
            expect(sources[0]?.stop).not.toHaveBeenCalled();
            expect(sources[0]?.disconnect).not.toHaveBeenCalled();
            expect(requests).toEqual(['combined']);
            expect(captureStarts).toHaveBeenCalledTimes(1);
            expect(captureStops).not.toHaveBeenCalled();
            expect(notice).not.toHaveBeenCalledWith(
                expect.stringContaining('Native audio engine did not start'),
                expect.anything()
            );
        } finally {
            notice.mockRestore();
        }
    });

    it('keeps count-in ownership coherent after a combined record-off', async () => {
        const { emittedAt, requests, captureStarts, captureStops } = await setupCombinedCountInScenario();
        toggleRecording();
        await vi.advanceTimersByTimeAsync(0);
        expect(captureStops).toHaveBeenCalledTimes(1);
        expect(transportStoreState.value?.isPlaying).toBe(true);
        expect(transportStoreState.value?.isRecording).toBe(false);
        expect(requests).toEqual(['combined']);
        expect(sources).toHaveLength(1);
        expectClickClipStart(sources[0]!, emittedAt + 0.1);
        expectNativeCountInClip();
        const anchor = sources[0]?.start.mock.calls[0]?.[0];
        if (anchor === undefined) {
            throw new Error('The fallback programme did not start');
        }
        ctxTime.now = anchor;
        await vi.advanceTimersByTimeAsync(150);
        expect(desktop.rollCalls).toHaveLength(1);
        expect(captureStarts).toHaveBeenCalledTimes(1);
        expect(captureStops).toHaveBeenCalledTimes(1);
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
