import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    type Track,
    type TrackStoreState,
    type TakeLaneStoreState,
    type GainEnvelopeStoreState,
    adjustmentLayerStore,
} from '#/modules/Arrangement/stores';
import { type AutomationStoreState } from '#/modules/Automation/stores';
import { createOfflineAutomationEvaluator } from '#/modules/Automation/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, type MidiStoreState } from '#/modules/MIDI/stores';
import {
    createGrooveMidiEventProjector,
    createChordPitchProjector,
    shouldPlayMidiEvent,
} from '#/modules/MIDI/useCases';
import { defaultTransportState, readSecondsAtBeat, type TransportState } from '#/modules/Transport/stores';
import {
    beatAtSecondsFromAnchor,
    projectPpqEndpoints,
    resolveTempoAtBeat,
    restoreTimelineMapSnapshot,
    restoreTransportSnapshot,
} from '#/modules/Transport/useCases';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { setAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';
import { registeredParameterChase } from '../../ports/registeredParameterChase';
import { MAX_OFFLINE_FRAMES } from '../../repositories/clampRenderFrameCount';
import { withNativeTimelineMaterialTransport } from '../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import { type NativeGraphTransport } from '../../repositories/nativeGraph/nativeGraphTransport';
import { type NativeGraphWireCommand } from '../../repositories/nativeGraph/serializeAudioGraphCommand';
import { type DeviceNodeEntry } from '../buildDeviceChain';
import { configureOfflineMidiEventProjection } from '../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../configureOfflinePpqEndpointProjection';
import { acquireRenderLock } from '../offlineRender/acquireRenderLock';
import { captureOfflineRenderInput } from '../offlineRender/captureOfflineRenderInput';
import { exportCancellationState } from '../offlineRender/exportCancellationState';
import { isExportActive } from '../offlineRender/isExportActive';
import { type OfflineRenderProjectSource } from '../offlineRender/OfflineRenderSource';
import { renderOfflineInput } from '../offlineRender/renderOfflineInput';
import { type OfflineRenderContext } from '../offlineRender/resolveRenderContext';
import { type OfflineTrackStrip } from '../offlineRender/types';
import { renderOffline } from '../renderOffline';

registerDeviceEnginePorts();

// Local, field-identical track factory; models are not re-exported, so this
// shape cannot be imported across modules.
const TrackDummy = {
    create: (overrides?: Partial<Track>): Track => ({
        id: 'track-1',
        name: 'Track 1',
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
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    }),
};

const emptyMidi: NonNullable<MidiStoreState> = {
    probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
};

type ScheduleTrackClipsInput = Parameters<typeof import('../offlineRender/scheduleTrackClips').scheduleTrackClips>[0];

const mocks = vi.hoisted(() => {
    const takeLanes: { value: TakeLaneStoreState | null } = { value: null };
    const envelopes: { value: GainEnvelopeStoreState } = { value: { envelopes: {} } };
    const automation: { value: AutomationStoreState } = { value: { lanes: [] } };
    return {
        sidechainStore: { value: { routes: [] as Array<Record<string, unknown>> } },
        addWorkletModule: vi.fn<() => Promise<void>>(),
        resolveRenderContext: vi.fn(),
        createOfflineTrackStrip: vi.fn(),
        scheduleTrackClips: vi.fn<(input: ScheduleTrackClipsInput) => Promise<void>>(() => Promise.resolve()),
        schedulePendingSuspends: vi.fn(),
        renderWithTimeout: vi.fn(),
        /**
         * Which command kind, if any, makes the backend refuse the batch carrying
         * it. `null` leaves the real backend entirely alone.
         *
         * The refusals the contract defines — a schema mismatch, a stale
         * correlation, an unimplemented command — are all unreachable through
         * `renderOffline`, because it issues a literal `schemaVersion`, no
         * correlation, and only supported commands. That makes them exactly the
         * kind of guard that rots: the code assuming a batch always applies sits
         * three lines from the code that guarantees it. This injects the refusal
         * the seam already models so the assumption is tested rather than trusted.
         */
        refusedCommandKind: null as string | null,
        selectOfflineRenderEngine: vi.fn(),
        realScheduler: false,
        realContext: false,
        buffers: new Map<string, AudioBuffer>(),
        takeLanes,
        envelopes,
        automation,
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    takeLaneStore: mocks.takeLanes,
    gainEnvelopeStore: mocks.envelopes,
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/stores')>()),
    automationStore: mocks.automation,
}));
vi.mock('../../stores/audioBufferCache', () => ({
    audioBufferCache: {
        get: (id: string) => mocks.buffers.get(id),
        has: (id: string) => mocks.buffers.has(id),
        readRuntimeMaterialPublication: () => undefined,
    },
}));
vi.mock('#/modules/Routing/stores', () => ({
    isSavedClapDetectorRoute: () => false,
    isSavedVst3DetectorRoute: () => false,
    clapAuxReturnKey: () => 'null',
    getClapAuxReturns: () => [],
    readPersistedClapAuxReturn: () => undefined,
    isClapAuxReturn: vi.fn(() => false),
    isPersistedClapAuxReturn: () => false,
    readClapAuxReturn: () => null,
    readClapAuxReturnWitness: vi.fn(() => undefined),
    sidechainStore: mocks.sidechainStore,
}));
vi.mock('../offlineRender/createWebAudioOfflineBackend', async (importOriginal) => {
    const original = await importOriginal<typeof import('../offlineRender/createWebAudioOfflineBackend')>();
    return {
        ...original,
        createWebAudioOfflineBackend: (
            deps: Parameters<typeof original.createWebAudioOfflineBackend>[0]
        ): ReturnType<typeof original.createWebAudioOfflineBackend> => {
            const backend = original.createWebAudioOfflineBackend(deps);
            return {
                ...backend,
                apply: (batch) => {
                    const refused = mocks.refusedCommandKind;
                    if (refused && batch.commands.some((command) => command.kind === refused)) {
                        return Promise.resolve({
                            acceptance: 'rejected',
                            application: 'not-applied',
                            reason: `injected refusal of "${refused}"`,
                        });
                    }
                    return backend.apply(batch);
                },
            };
        },
    };
});
vi.mock('../offlineRender/selectOfflineRenderEngine', () => ({
    selectOfflineRenderEngine: mocks.selectOfflineRenderEngine,
}));
vi.mock('../offlineRender/resolveRenderContext', async (importOriginal) => {
    const original = await importOriginal<typeof import('../offlineRender/resolveRenderContext')>();
    return {
        resolveRenderContext: (...args: Parameters<typeof original.resolveRenderContext>) =>
            mocks.realContext ? original.resolveRenderContext(...args) : mocks.resolveRenderContext(...args),
    };
});
vi.mock('../offlineRender/createOfflineTrackStrip', () => ({
    createOfflineTrackStrip: mocks.createOfflineTrackStrip,
}));
vi.mock('../offlineRender/scheduleTrackClips', async (importOriginal) => {
    const original = await importOriginal<typeof import('../offlineRender/scheduleTrackClips')>();
    return {
        scheduleTrackClips: (input: Parameters<typeof original.scheduleTrackClips>[0]) =>
            mocks.realScheduler ? original.scheduleTrackClips(input) : mocks.scheduleTrackClips(input),
    };
});
vi.mock('../offlineRender/schedulePendingSuspends', async (importOriginal) => {
    const original = await importOriginal<typeof import('../offlineRender/schedulePendingSuspends')>();
    return {
        schedulePendingSuspends: (...args: Parameters<typeof original.schedulePendingSuspends>) =>
            mocks.realScheduler ? original.schedulePendingSuspends(...args) : mocks.schedulePendingSuspends(...args),
    };
});
vi.mock('../offlineRender/renderWithTimeout', () => ({
    renderWithTimeout: mocks.renderWithTimeout,
}));
// The rendered buffer here is a stand-in object, which no head can be cropped from.
vi.mock('../offlineRender/webCompensationHeadFrames', () => ({
    webCompensationHeadFrames: () => 0,
}));
vi.mock('../offlineRender/resolveDynamicsWarmupFrameCount', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../offlineRender/resolveDynamicsWarmupFrameCount')>();
    return {
        ...actual,
        resolveDynamicsWarmupFrameCount: () => 0,
    };
});

function makeParam() {
    return {
        value: 1,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
        setTargetAtTime: vi.fn(),
    };
}

class SnapshotAudioBuffer {
    readonly channels: Float32Array[];
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: options.numberOfChannels }, () => new Float32Array(options.length));
    }
    getChannelData(channel: number) {
        return this.channels[channel]!;
    }
    copyToChannel(data: Float32Array, channel: number) {
        this.getChannelData(channel).set(data);
    }
}

/** Whether a direct connect or a connector's unity-gain tree leads to `destination`. */
function connectsThroughGains(source: unknown, destination: unknown): boolean {
    const seen = new Set<object>();
    const stack: unknown[] = [source];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === destination) {
            return true;
        }
        if (!current || typeof current !== 'object' || seen.has(current)) {
            continue;
        }
        seen.add(current);
        const calls = (current as { connect?: { mock?: { calls?: unknown[][] } } }).connect?.mock?.calls;
        if (!Array.isArray(calls)) {
            continue;
        }
        for (const call of calls) {
            stack.push(call[0]);
        }
    }
    return false;
}

const sources: {
    buffer: AudioBuffer | null;
    playbackRate: ReturnType<typeof makeParam>;
    start: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
}[] = [];

type FakeGain = {
    gain: ReturnType<typeof makeParam>;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

type FakeDelay = {
    delayTime: { value: number };
    connect: ReturnType<typeof vi.fn>;
};

const createdContexts: Array<{
    channels: number;
    frames: number;
    sampleRate: number;
    gains: FakeGain[];
    delays: FakeDelay[];
    destination: object;
    audioWorklet: { addModule: ReturnType<typeof vi.fn> };
}> = [];

class FakeOfflineAudioContext {
    gains: FakeGain[] = [];
    delays: FakeDelay[] = [];
    destination = {};
    audioWorklet = { addModule: mocks.addWorkletModule };

    sampleRate: number;
    currentTime = 0;
    constructor(channels: number, frames: number, sampleRate: number) {
        this.sampleRate = sampleRate;
        createdContexts.push({
            channels,
            frames,
            sampleRate,
            gains: this.gains,
            delays: this.delays,
            destination: this.destination,
            audioWorklet: this.audioWorklet,
        });
    }

    createBufferSource() {
        const source = {
            buffer: null as AudioBuffer | null,
            playbackRate: makeParam(),
            start: vi.fn(),
            connect: vi.fn(),
        };
        sources.push(source);
        return source;
    }

    createGain(): FakeGain {
        const gain: FakeGain = { gain: makeParam(), connect: vi.fn(), disconnect: vi.fn() };
        this.gains.push(gain);
        return gain;
    }

    createDelay(): FakeDelay {
        const delay: FakeDelay = { delayTime: { value: 0 }, connect: vi.fn() };
        this.delays.push(delay);
        return delay;
    }
}

function makeStrip(trackId = 'track-1'): OfflineTrackStrip {
    const makeNode = () => ({ connect: vi.fn(), gain: makeParam() });
    return {
        trackId,
        inputNode: makeNode() as unknown as GainNode,
        preFaderTap: makeNode() as unknown as GainNode,
        faderNode: makeNode() as unknown as GainNode,
        vcaGainNode: makeNode() as unknown as GainNode,
        postFaderGain: makeNode() as unknown as GainNode,
        panNode: { connect: vi.fn(), pan: { ...makeParam(), value: 0 } } as unknown as StereoPannerNode,
        panLawGain: makeNode() as unknown as GainNode,
        outputNode: makeNode() as unknown as GainNode,
        deviceEntries: [],
    };
}

function makeContext(overrides?: Partial<OfflineRenderContext>): OfflineRenderContext {
    // No tail: the region runs as long as the render unless a case says otherwise.
    const regionEndSeconds = overrides?.regionEndSeconds ?? overrides?.durationSeconds ?? 2;
    return {
        regionEndSeconds,
        tracks: { tracks: [] } as unknown as TrackStoreState,
        midi: emptyMidi,
        transport: { masterGain: 50 } as TransportState,
        defaultTempo: 120,
        changes: [],
        startBeat: 0,
        durationSeconds: 2,
        tailSeconds: 0,
        projectMidiEvents: ({ events }) => events,
        selectMidiEventProbability: () => true,
        projectChordPitch: ({ pitch }) => pitch,
        projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => ({
            startSamples: startPpq * sampleRate,
            endSamples: endPpq * sampleRate,
            durationSamples: (endPpq - startPpq) * sampleRate,
            startSeconds: startPpq,
            endSeconds: endPpq,
            durationSeconds: endPpq - startPpq,
        }),
        processYeastMidi: null,
        resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
        evaluateAutomationValue: null,
        ...overrides,
    };
}

const renderedBuffer = { length: 42 } as unknown as AudioBuffer;

/**
 * Tempo maps in a 120 BPM project whose beat 6 only lands on the right second
 * when the render walks the map the way live playback does: a ramp from beat 0,
 * and a lone change after beat 0, whose tempo governs the timeline before it.
 */
const TEMPO_MAP_CASES: readonly {
    label: string;
    changes: OfflineRenderContext['changes'];
    /** Closed form for the seconds at beat 6. */
    secondsAtBeatSix: number;
}[] = [
    {
        label: 'a linear ramp from beat 0',
        changes: [
            { id: 'start', beat: 0, tempo: 100, curve: 'linear' },
            { id: 'end', beat: 8, tempo: 200, curve: 'instant' },
        ],
        secondsAtBeatSix: 4.8 * Math.log(1.75),
    },
    {
        label: 'one 90 BPM change at beat 4',
        changes: [{ id: 'slow', beat: 4, tempo: 90, curve: 'instant' }],
        // Six beats at 90 BPM: the first change governs before it, as live.
        secondsAtBeatSix: 4,
    },
];

/** A printed-head export's sectioned render, answering the same zero PCM as the one-shot stub. */
function sectionedZeroTransport(): Pick<NativeGraphTransport, 'beginGraphOffline' | 'nextGraphOfflineSection'> {
    let frames = 0;
    let delivered = 0;
    const sectionFrames = 4_096;
    return {
        beginGraphOffline: (input) => {
            frames = input.frames;
            delivered = 0;
            return Promise.resolve({ frames });
        },
        nextGraphOfflineSection: () => {
            const count = Math.min(sectionFrames, frames - delivered);
            delivered += count;
            return Promise.resolve(new Uint8Array(count * 8));
        },
    };
}

describe('renderOffline — graph construction and lifecycle', () => {
    beforeEach(() => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        vi.clearAllMocks();
        createdContexts.length = 0;
        sources.length = 0;
        mocks.realScheduler = false;
        mocks.realContext = false;
        mocks.buffers.clear();
        mocks.takeLanes.value = null;
        mocks.automation.value = { lanes: [] };
        mocks.envelopes.value = { envelopes: {} };
        vi.stubGlobal('AudioBuffer', SnapshotAudioBuffer);
        vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
        mocks.sidechainStore.value.routes = [];
        mocks.refusedCommandKind = null;
        mocks.selectOfflineRenderEngine.mockResolvedValue({
            engine: 'web-audio/offline',
            reason: 'browser',
            degraded: false,
        });
        mocks.addWorkletModule.mockResolvedValue();
        mocks.resolveRenderContext.mockReturnValue(makeContext());
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: { id: string }) =>
            Promise.resolve(makeStrip(track.id))
        );
        mocks.renderWithTimeout.mockResolvedValue(renderedBuffer);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('forwards the captured inverse to mix scheduling and writes ramp-aligned moving layer gain', async () => {
        const changes = [
            { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' as const },
            { id: 'end', beat: 8, tempo: 200, curve: 'instant' as const },
        ];
        const inverse = vi.fn(beatAtSecondsFromAnchor);
        const track = TrackDummy.create();
        const strip = makeStrip(track.id);
        mocks.createOfflineTrackStrip.mockResolvedValue(strip);
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({
                tracks: { tracks: [track] } as TrackStoreState,
                durationSeconds: 0.015,
                changes,
                projectPpqEndpoints,
                beatAtSecondsFromAnchor: inverse,
            })
        );
        adjustmentLayerStore.set({
            layers: [
                {
                    id: 'fade',
                    name: 'Fade',
                    effectType: 'volume',
                    enabled: true,
                    mix: 1,
                    parameters: [{ name: 'Gain', value: -12, min: -60, max: 12, unit: 'dB' }],
                    affectedTrackIds: [track.id],
                    insertionIndex: 0,
                    color: 'red',
                    regions: [{ id: 'region', startBeat: 0, endBeat: 8, blend: 1, fadeInBeats: 8, fadeOutBeats: 0 }],
                },
            ],
        });
        restoreTransportSnapshot({ ...defaultTransportState, scheduleGrainMs: 10 });
        try {
            await renderOffline({ durationBeats: 8 });
            expect(mocks.scheduleTrackClips.mock.calls[0]?.[0].projections.beatAtSecondsFromAnchor).toBe(inverse);
            expect(inverse).toHaveBeenCalledWith(changes, 0, 0.01, 120);
            const beat = (100 * Math.exp(0.01 / 4.8) - 100) / 12.5;
            expect(strip.faderNode.gain.setValueAtTime).toHaveBeenCalledWith(
                expect.closeTo(0.8 * (1 + ((10 ** (-12 / 20) - 1) * beat) / 8), 10),
                0.01
            );
        } finally {
            adjustmentLayerStore.set({ layers: [] });
            restoreTransportSnapshot(defaultTransportState);
        }
    });

    it.each([4, 0])('refuses an active export before capturing a request of %s beats', async (durationBeats) => {
        const readBuffer = vi.spyOn(mocks.buffers, 'get');
        const releaseActiveExport = acquireRenderLock('musician-export');
        exportCancellationState.cancelFlag = true;
        try {
            await expect(renderOffline(durationBeats)).rejects.toThrow('An export is already in progress');
            expect(mocks.resolveRenderContext).not.toHaveBeenCalled();
            expect(readBuffer).not.toHaveBeenCalled();
            expect(exportCancellationState.cancelFlag).toBe(true);
            expect(isExportActive()).toBe(true);
        } finally {
            releaseActiveExport();
            exportCancellationState.cancelFlag = false;
            readBuffer.mockRestore();
        }
    });

    it('keeps strip state and output routing captured before asynchronous engine preparation', async () => {
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<{ engine: 'web-audio/offline'; reason: string; degraded: false }>();
        mocks.selectOfflineRenderEngine.mockImplementation(() => {
            started.resolve();
            return resume.promise;
        });
        const track = TrackDummy.create({ id: 'source', gain: 0.4, outputId: 'return' });
        const bus = TrackDummy.create({ id: 'return', kind: 'bus' });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({
                tracks: { tracks: [track, bus] } as unknown as TrackStoreState,
            })
        );
        const strips = new Map<string, OfflineTrackStrip>();
        mocks.createOfflineTrackStrip.mockImplementation((_context: OfflineAudioContext, source: Track) => {
            const strip = makeStrip(source.id);
            strip.faderNode.gain.value = source.gain;
            strips.set(source.id, strip);
            return Promise.resolve(strip);
        });

        const rendering = renderOffline(4);
        await started.promise;
        track.gain = 0.9;
        track.outputId = 'hw_out';
        resume.resolve({ engine: 'web-audio/offline', reason: 'browser', degraded: false });
        await rendering;

        expect(strips.get('source')!.faderNode.gain.value).toBe(0.4);
        expect(connectsThroughGains(strips.get('source')!.outputNode, strips.get('return')!.inputNode)).toBe(true);
    });

    it('schedules captured PCM, comping offsets, envelopes and automation after live inputs change', async () => {
        mocks.realScheduler = true;
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<{ engine: 'web-audio/offline'; reason: string; degraded: false }>();
        mocks.selectOfflineRenderEngine.mockImplementation(() => {
            started.resolve();
            return resume.promise;
        });
        const clip: Track['clips'][number] = {
            id: 'clip',
            trackId: 'source',
            name: 'Recorded',
            type: 'audio',
            startBeat: 0,
            endBeat: 2,
            audioBufferId: 'pcm',
            gain: 1,
            color: '#fff',
            locked: false,
            muted: false,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };
        const track = TrackDummy.create({ id: 'source', clips: [clip] });
        const pcm = new AudioBuffer({ length: 48_000 * 4, numberOfChannels: 1, sampleRate: 48_000 });
        pcm.getChannelData(0).fill(0.25);
        mocks.buffers.set('pcm', pcm);
        mocks.takeLanes.value = {
            lanes: [
                {
                    id: 'lane',
                    trackId: 'source',
                    takes: [
                        {
                            id: 'take',
                            clipId: 'clip',
                            name: 'Take',
                            startBeat: 0,
                            endBeat: 2,
                            selected: true,
                            sourceOffsetBeats: 1,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 2, takeId: 'take' }],
                },
            ],
        };
        mocks.envelopes.value = {
            envelopes: {
                clip: { clipId: 'clip', enabled: true, points: [{ id: 'point', beatOffset: 0, gainDb: -6 }] },
            },
        };
        mocks.automation.value = {
            lanes: [
                {
                    id: 'pan',
                    trackId: 'source',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    points: [{ beat: 0, value: -0.5, curve: 'step', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: -1,
                    maxValue: 1,
                },
            ],
        };
        mocks.resolveRenderContext.mockReturnValue(makeContext({ tracks: { tracks: [track] } as TrackStoreState }));
        const strip = makeStrip('source');
        mocks.createOfflineTrackStrip.mockResolvedValue(strip);

        const rendering = renderOffline({ durationBeats: 2, sampleRate: 48_000 });
        await started.promise;
        pcm.getChannelData(0).fill(0.9);
        mocks.buffers.clear();
        mocks.takeLanes.value.lanes[0]!.takes[0]!.sourceOffsetBeats = 0;
        mocks.envelopes.value.envelopes.clip!.points[0]!.gainDb = 0;
        mocks.automation.value.lanes[0]!.points[0]!.value = 0.8;
        resume.resolve({ engine: 'web-audio/offline', reason: 'browser', degraded: false });
        await rendering;

        expect(sources).toHaveLength(1);
        expect(sources[0]!.buffer).not.toBe(pcm);
        expect(sources[0]!.buffer!.getChannelData(0)[0]).toBe(0.25);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0.5, 2);
        expect(strip.panNode.pan.setValueAtTime).toHaveBeenCalledWith(-0.5, 0);
        const envelopeValues = createdContexts[0]!.gains.flatMap((gain) =>
            gain.gain.setValueAtTime.mock.calls.map(([value]) => value)
        );
        expect(envelopeValues).toContainEqual(expect.closeTo(10 ** (-6 / 20), 6));
    });

    it.each(TEMPO_MAP_CASES)(
        'web render lands a clip and a pan step at the seconds live playback reaches them under $label',
        async ({ changes, secondsAtBeatSix }) => {
            mocks.realScheduler = true;
            const sampleRate = 48_000;
            restoreTransportSnapshot({ tempo: 120 });
            restoreTimelineMapSnapshot({ tempoMap: { changes } });
            const liveSecondsAtBeatSix = Math.round(readSecondsAtBeat({ beat: 6 }) * sampleRate) / sampleRate;
            const track = TrackDummy.create({
                id: 'ramped',
                clips: [
                    {
                        id: 'clip',
                        trackId: 'ramped',
                        name: 'Recorded',
                        type: 'audio',
                        startBeat: 6,
                        endBeat: 7,
                        audioBufferId: 'pcm',
                        gain: 1,
                        color: '#fff',
                        locked: false,
                        muted: false,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                ],
            });
            mocks.buffers.set('pcm', new AudioBuffer({ length: sampleRate * 2, numberOfChannels: 1, sampleRate }));
            mocks.automation.value = {
                lanes: [
                    {
                        id: 'pan',
                        trackId: 'ramped',
                        parameterId: 'pan',
                        parameterName: 'Pan',
                        points: [
                            { beat: 0, value: -0.5, curve: 'step', tension: 0 },
                            { beat: 6, value: 0.5, curve: 'step', tension: 0 },
                        ],
                        objects: [],
                        visible: true,
                        enabled: true,
                        collapsed: false,
                        minValue: -1,
                        maxValue: 1,
                    },
                ],
            };
            mocks.resolveRenderContext.mockReturnValue(
                makeContext({
                    tracks: { tracks: [track] } as TrackStoreState,
                    changes,
                    durationSeconds: 5,
                    projectPpqEndpoints,
                })
            );
            const strip = makeStrip('ramped');
            mocks.createOfflineTrackStrip.mockResolvedValue(strip);

            try {
                await renderOffline({ durationBeats: 8, sampleRate });
            } finally {
                restoreTimelineMapSnapshot({ tempoMap: { changes: [] } });
            }

            // The 120 BPM default would put beat 6 at 3 s, whatever the map says.
            expect(liveSecondsAtBeatSix).toBeCloseTo(secondsAtBeatSix, 4);
            expect(sources).toHaveLength(1);
            expect(sources[0]!.start.mock.calls[0]![0]).toBeCloseTo(liveSecondsAtBeatSix, 9);
            expect(strip.panNode.pan.setValueAtTime).toHaveBeenCalledWith(0.5, expect.closeTo(liveSecondsAtBeatSix, 9));
        }
    );

    it('dispatches the captured MIDI pitch and frame after notes change during preparation', async () => {
        mocks.realScheduler = true;
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<{ engine: 'web-audio/offline'; reason: string; degraded: false }>();
        mocks.selectOfflineRenderEngine.mockImplementation(() => {
            started.resolve();
            return resume.promise;
        });
        const track = TrackDummy.create({
            id: 'source',
            kind: 'midi',
            devices: [{ id: 'instrument', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} }],
            clips: [
                {
                    id: 'clip',
                    trackId: 'source',
                    name: 'Notes',
                    type: 'midi',
                    startBeat: 0,
                    endBeat: 4,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                },
            ],
        });
        const midi = {
            ...emptyMidi,
            notesByClipId: { clip: [{ id: 'note', pitch: 64, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [track] } as TrackStoreState, midi, durationSeconds: 4 })
        );
        const strip = makeStrip('source');
        const node = { inputNode: strip.inputNode, outputNode: strip.inputNode, nodes: [strip.inputNode] };
        const controls = { noteOn: vi.fn(), noteOff: vi.fn() };
        strip.deviceEntries = [
            {
                deviceId: 'instrument',
                deviceType: 'fermenter',
                contributesAudio: true,
                node,
                strategy: { node, acceptsNotes: true, setParam: vi.fn(), resolveOfflineAutomation: () => null },
                instrumentControls: controls,
            },
        ];
        mocks.createOfflineTrackStrip.mockResolvedValue(strip);
        const rendering = renderOffline({ durationBeats: 4, sampleRate: 48_000 });
        await started.promise;
        midi.notesByClipId.clip[0]!.pitch = 72;
        midi.notesByClipId.clip[0]!.startBeat = 3;
        resume.resolve({ engine: 'web-audio/offline', reason: 'browser', degraded: false });
        await rendering;
        expect(controls.noteOn).toHaveBeenCalledExactlyOnceWith({
            noteOrPad: 64,
            velocity: 100,
            sampleFrame: 48_000,
            channel: 0,
        });
        expect(controls.noteOff).toHaveBeenCalledExactlyOnceWith({ noteOrPad: 64, sampleFrame: 96_000, channel: 0 });
    });

    it('sends captured PCM, comping and automation to the native backend after live replacement', async () => {
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<{ engine: 'native/offline'; transport: NativeGraphTransport }>();
        mocks.selectOfflineRenderEngine.mockImplementation(() => {
            started.resolve();
            return resume.promise;
        });
        const clip: Track['clips'][number] = {
            id: 'clip',
            trackId: 'source',
            name: 'Recorded',
            type: 'audio',
            startBeat: 0,
            endBeat: 2,
            audioBufferId: 'pcm',
            gain: 0.6,
            color: '#fff',
            locked: false,
            muted: false,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };
        const track = TrackDummy.create({ id: 'source', gain: 0.4, clips: [clip] });
        const pcm = new AudioBuffer({ length: 48_000 * 4, numberOfChannels: 1, sampleRate: 48_000 });
        pcm.getChannelData(0).fill(0.125);
        mocks.buffers.set('pcm', pcm);
        mocks.takeLanes.value = {
            lanes: [
                {
                    id: 'lane',
                    trackId: 'source',
                    takes: [
                        {
                            id: 'take',
                            clipId: 'clip',
                            name: 'Take',
                            startBeat: 0,
                            endBeat: 2,
                            selected: true,
                            sourceOffsetBeats: 1,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 2, takeId: 'take' }],
                },
            ],
        };
        mocks.automation.value = {
            lanes: [
                {
                    id: 'pan',
                    trackId: 'source',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    points: [{ beat: 0, value: -0.5, curve: 'step', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: -1,
                    maxValue: 1,
                },
            ],
        };
        mocks.resolveRenderContext.mockReturnValue(makeContext({ tracks: { tracks: [track] } as TrackStoreState }));
        const commands: NativeGraphWireCommand[] = [];
        const samples: Uint8Array[] = [];
        const unexpected = () => Promise.reject(new Error('Unexpected native operation'));
        const transport: NativeGraphTransport = withNativeTimelineMaterialTransport({
            registerTimelineSample: ({ pcm }) => {
                samples.push(pcm);
                return Promise.resolve();
            },
            beginLevainBank: unexpected,
            registerLevainSample: unexpected,
            commitLevainBank: unexpected,
            releaseLevainBank: unexpected,
            applyGraphCommands: unexpected,
            ...sectionedZeroTransport(),
            renderGraphOffline: ({ frames }) => Promise.resolve(new Uint8Array(frames * 8)),
            mapGraphBatch: ({ batch }) => {
                commands.push(...batch.commands);
                return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
            },
        });
        const rendering = renderOffline({ durationBeats: 2, sampleRate: 48_000 });
        await started.promise;
        pcm.getChannelData(0).fill(0.9);
        mocks.buffers.clear();
        track.gain = 0.9;
        clip.gain = 0.1;
        mocks.takeLanes.value.lanes[0]!.takes[0]!.sourceOffsetBeats = 0;
        mocks.automation.value.lanes[0]!.points[0]!.value = 0.8;
        resume.resolve({ engine: 'native/offline', transport });
        await rendering;
        expect(samples).toHaveLength(1);
        expect(new DataView(samples[0]!.buffer, samples[0]!.byteOffset).getFloat32(0, true)).toBe(0.125);
        expect(commands).toContainEqual(
            expect.objectContaining({ kind: 'create-track-strip', state: expect.objectContaining({ gain: 0.4 }) })
        );
        expect(commands).toContainEqual(
            expect.objectContaining({
                kind: 'schedule-clip',
                playback: expect.objectContaining({ gain: 0.6, sourceOffsetSeconds: 0.5 }),
            })
        );
        expect(commands).toContainEqual(
            expect.objectContaining({
                kind: 'write-parameter',
                target: { kind: 'track-pan', trackId: 'source' },
                write: expect.objectContaining({ value: -25 }),
            })
        );
    });

    it('constructs an alternate document with its own tempo and automation without borrowing live project state', async () => {
        mocks.realContext = true;
        configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: createGrooveMidiEventProjector,
            createChordPitchProjector,
            selectProbability: shouldPlayMidiEvent,
            evaluateAutomationValue: () => null,
            createAutomationValueEvaluator: createOfflineAutomationEvaluator,
        });
        const track = TrackDummy.create({
            id: 'alternate',
            gain: 0.7,
            clips: [
                {
                    id: 'clip',
                    trackId: 'alternate',
                    name: 'Audio',
                    type: 'audio',
                    startBeat: 1,
                    endBeat: 2,
                    audioBufferId: 'pcm',
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                },
            ],
        });
        const project: OfflineRenderProjectSource = {
            tracks: { tracks: [track], selectedTrackId: null },
            midi: emptyMidi,
            transport: { ...defaultTransportState, tempo: 60, masterGain: 80 },
            tempoMap: null,
            timeSignatureMap: null,
            automationLanes: [
                {
                    id: 'pan',
                    trackId: 'alternate',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    points: [{ beat: 0, value: -0.5, curve: 'step', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: -1,
                    maxValue: 1,
                },
            ],
            takeLanes: null,
            gainEnvelopes: {},
            sidechainRoutes: [],
            grooveTemplates: null,
            chordTrack: null,
            yeastProcessorsByDevice: {},
        };
        const pcm = new AudioBuffer({ length: 48_000 * 2, numberOfChannels: 1, sampleRate: 48_000 });
        mocks.buffers.set('pcm', pcm);
        mocks.automation.value = {
            lanes: [{ ...project.automationLanes[0]!, points: [{ beat: 0, value: 0.8, curve: 'step', tension: 0 }] }],
        };
        const liveBefore = structuredClone(mocks.automation.value);
        const commands: NativeGraphWireCommand[] = [];
        const unexpected = () => Promise.reject(new Error('Unexpected native operation'));
        const transport: NativeGraphTransport = withNativeTimelineMaterialTransport({
            registerTimelineSample: () => Promise.resolve(),
            beginLevainBank: unexpected,
            registerLevainSample: unexpected,
            commitLevainBank: unexpected,
            releaseLevainBank: unexpected,
            applyGraphCommands: unexpected,
            ...sectionedZeroTransport(),
            renderGraphOffline: ({ frames }) => Promise.resolve(new Uint8Array(frames * 8)),
            mapGraphBatch: ({ batch }) => {
                commands.push(...batch.commands);
                return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
            },
        });
        mocks.selectOfflineRenderEngine.mockResolvedValue({ engine: 'native/offline', transport });
        await renderOfflineInput(captureOfflineRenderInput({ durationBeats: 2, sampleRate: 48_000 }, { project }));
        expect(commands).toContainEqual(
            expect.objectContaining({
                kind: 'create-track-strip',
                trackId: 'alternate',
                state: expect.objectContaining({ gain: 0.7 }),
            })
        );
        expect(commands).toContainEqual(
            expect.objectContaining({
                kind: 'schedule-clip',
                playback: expect.objectContaining({ startTime: 1, durationSeconds: 1 }),
            })
        );
        expect(commands).toContainEqual(
            expect.objectContaining({
                kind: 'write-parameter',
                target: { kind: 'track-pan', trackId: 'alternate' },
                write: expect.objectContaining({ value: -25 }),
            })
        );
        expect(mocks.automation.value).toEqual(liveBefore);
        expect(project.tracks!.tracks[0]!.gain).toBe(0.7);
    });

    it.each(TEMPO_MAP_CASES)(
        'native render places a clip and an automation step at the seconds live playback reaches them under $label',
        async ({ changes, secondsAtBeatSix }) => {
            mocks.realContext = true;
            configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
            registeredParameterChase.fill(() => []);
            configureOfflineMidiEventProjection({
                createProjector: createGrooveMidiEventProjector,
                createChordPitchProjector,
                selectProbability: shouldPlayMidiEvent,
                evaluateAutomationValue: () => null,
                createAutomationValueEvaluator: createOfflineAutomationEvaluator,
            });
            const sampleRate = 48_000;
            restoreTransportSnapshot({ tempo: 120 });
            restoreTimelineMapSnapshot({ tempoMap: { changes } });
            // Live playback reaches beat 6 here; the render must land on the same sample.
            const liveSecondsAtBeatSix = Math.round(readSecondsAtBeat({ beat: 6 }) * sampleRate) / sampleRate;
            const track = TrackDummy.create({
                id: 'ramped',
                clips: [
                    {
                        id: 'clip',
                        trackId: 'ramped',
                        name: 'Audio',
                        type: 'audio',
                        startBeat: 6,
                        endBeat: 7,
                        audioBufferId: 'pcm',
                        gain: 1,
                        color: '#fff',
                        locked: false,
                        muted: false,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                ],
            });
            const panLane = {
                id: 'pan',
                trackId: 'ramped',
                parameterId: 'pan',
                parameterName: 'Pan',
                points: [
                    { beat: 0, value: -0.5, curve: 'step' as const, tension: 0 },
                    { beat: 6, value: 0.5, curve: 'step' as const, tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: -1,
                maxValue: 1,
            };
            const project: OfflineRenderProjectSource = {
                tracks: { tracks: [track], selectedTrackId: null },
                midi: emptyMidi,
                transport: { ...defaultTransportState, tempo: 120, masterGain: 80 },
                tempoMap: { changes },
                timeSignatureMap: null,
                automationLanes: [panLane],
                takeLanes: null,
                gainEnvelopes: {},
                sidechainRoutes: [],
                grooveTemplates: null,
                chordTrack: null,
                yeastProcessorsByDevice: {},
            };
            mocks.buffers.set('pcm', new AudioBuffer({ length: sampleRate * 2, numberOfChannels: 1, sampleRate }));
            const commands: NativeGraphWireCommand[] = [];
            const unexpected = () => Promise.reject(new Error('Unexpected native operation'));
            const transport: NativeGraphTransport = withNativeTimelineMaterialTransport({
                registerTimelineSample: () => Promise.resolve(),
                beginLevainBank: unexpected,
                registerLevainSample: unexpected,
                commitLevainBank: unexpected,
                releaseLevainBank: unexpected,
                applyGraphCommands: unexpected,
                ...sectionedZeroTransport(),
                renderGraphOffline: ({ frames }) => Promise.resolve(new Uint8Array(frames * 8)),
                mapGraphBatch: ({ batch }) => {
                    commands.push(...batch.commands);
                    return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
                },
            });
            mocks.selectOfflineRenderEngine.mockResolvedValue({ engine: 'native/offline', transport });
            try {
                await renderOfflineInput(captureOfflineRenderInput({ durationBeats: 8, sampleRate }, { project }));
            } finally {
                restoreTimelineMapSnapshot({ tempoMap: { changes: [] } });
            }

            // The 120 BPM default would put beat 6 at 3 s, whatever the map says.
            expect(liveSecondsAtBeatSix).toBeCloseTo(secondsAtBeatSix, 4);
            expect(commands).toContainEqual(
                expect.objectContaining({
                    kind: 'schedule-clip',
                    playback: expect.objectContaining({ startTime: expect.closeTo(liveSecondsAtBeatSix, 9) }),
                })
            );
            expect(commands).toContainEqual(
                expect.objectContaining({
                    kind: 'write-parameter',
                    target: { kind: 'track-pan', trackId: 'ramped' },
                    write: expect.objectContaining({
                        shape: 'step',
                        value: 25,
                        time: expect.closeTo(liveSecondsAtBeatSix, 9),
                    }),
                })
            );
        }
    );

    it('renders an explicit alternate capture through native commands without changing the live project', async () => {
        const track = TrackDummy.create({ id: 'source', gain: 0.3 });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [track] } as TrackStoreState, durationSeconds: 1 / 48_000 })
        );
        const captured = captureOfflineRenderInput({ durationBeats: 1, sampleRate: 48_000 });
        captured.renderContext.tracks!.tracks[0]!.gain = 0.7;
        const commands: NativeGraphWireCommand[] = [];
        const unexpected = () => Promise.reject(new Error('Unexpected native operation'));
        const transport: NativeGraphTransport = withNativeTimelineMaterialTransport({
            registerTimelineSample: unexpected,
            beginLevainBank: unexpected,
            registerLevainSample: unexpected,
            commitLevainBank: unexpected,
            releaseLevainBank: unexpected,
            applyGraphCommands: unexpected,
            ...sectionedZeroTransport(),
            renderGraphOffline: ({ frames }) => Promise.resolve(new Uint8Array(frames * 8)),
            mapGraphBatch: ({ batch }) => {
                commands.push(...batch.commands);
                return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
            },
        });
        mocks.selectOfflineRenderEngine.mockResolvedValue({ engine: 'native/offline', transport });
        await renderOfflineInput(captured);
        expect(commands).toContainEqual(
            expect.objectContaining({
                kind: 'create-track-strip',
                trackId: 'source',
                state: expect.objectContaining({ gain: 0.7 }),
            })
        );
        expect(track.gain).toBe(0.3);
    });

    // `captureOfflineRenderInput` builds `nativeDevices` from
    // `projectDeviceForNativeBody`, which folds a bacteria device's
    // modulation-assignment table in through the runtime sink's
    // `nativeModAssignments` hook rather than reading `deviceState` itself.
    // This proves the wiring one level up, where the native export actually
    // reads the captured value from.
    it('carries a bacteria device’s modulation-assignment rows into the captured native device', () => {
        const track = TrackDummy.create({
            id: 'bacteria-track',
            devices: [
                {
                    id: 'device-a',
                    name: 'Bacteria',
                    type: 'bacteria',
                    bypassed: false,
                    parameterValues: {},
                    deviceState: { version: 1, data: {} },
                },
            ],
        });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [track] } as unknown as TrackStoreState })
        );
        const rows = [{ sourceId: 0, targetParam: 1, amount: 0.9 }];
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            nativeModAssignments: ({ deviceType, deviceState }) => {
                expect(deviceType).toBe('bacteria');
                expect(deviceState).toEqual({ version: 1, data: {} });
                return rows;
            },
        });
        try {
            const captured = captureOfflineRenderInput({ durationBeats: 1, sampleRate: 48_000 });
            expect(captured.nativeDevices.get('device-a')).toEqual(expect.objectContaining({ modAssignments: rows }));
        } finally {
            setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        }
    });

    it('rejects a non-finite duration with an export error before resolving any project state', async () => {
        await expect(renderOffline(Number.NaN)).rejects.toThrow(/Invalid export duration/);
        expect(mocks.resolveRenderContext).not.toHaveBeenCalled();
    });

    it('creates a stereo context sized from duration and sample rate and applies the project master gain', async () => {
        mocks.resolveRenderContext.mockReturnValue(makeContext({ durationSeconds: 2 }));

        const buffer = await renderOffline({ durationBeats: 4, sampleRate: 48_000 });

        expect(buffer).toBe(renderedBuffer);
        expect(createdContexts).toHaveLength(1);
        expect(createdContexts[0]!.channels).toBe(2);
        expect(createdContexts[0]!.frames).toBe(96_000);
        expect(createdContexts[0]!.sampleRate).toBe(48_000);
        // masterGain is the first gain created; project masterGain 50/100 → 0.5.
        const masterGain = createdContexts[0]!.gains[0]!;
        expect(masterGain.gain.value).toBe(0.5);
        expect(masterGain.connect).toHaveBeenCalledWith(createdContexts[0]!.destination);
    });

    it('clamps the frame count to the browser-safe maximum for absurd durations', async () => {
        mocks.resolveRenderContext.mockReturnValue(makeContext({ durationSeconds: 10 ** 9 }));

        await renderOffline({ durationBeats: 4, sampleRate: 48_000 });

        expect(createdContexts[0]!.frames).toBe(MAX_OFFLINE_FRAMES);
    });

    it('clamps an out-of-range project master gain into the fader ceiling and defaults to 80% when transport is missing', async () => {
        // 300 / 100 = 3.0, still past FADER_MAX_GAIN (≈ 1.995), so the product
        // is clamped.
        mocks.resolveRenderContext.mockReturnValue(makeContext({ transport: { masterGain: 300 } as TransportState }));
        await renderOffline(4);
        expect(createdContexts[0]!.gains[0]!.gain.value).toBeCloseTo(FADER_MAX_GAIN, 6);

        mocks.resolveRenderContext.mockReturnValue(makeContext({ transport: null }));
        await renderOffline(4);
        expect(createdContexts[1]!.gains[0]!.gain.value).toBeCloseTo(0.8, 6);
    });

    it('routes strips to master, buses, other track inputs, or master fallback by outputId', async () => {
        const hwTrack = TrackDummy.create({ id: 't-hw', outputId: 'hw_out' });
        const busTrack = TrackDummy.create({
            id: 'bus-1',
            kind: 'bus',
            gain: 0.9,
            outputId: 'hw_out',
            devices: [{ id: 'return-fx', type: 'builtin-gain', name: 'Gain', bypassed: false, parameterValues: {} }],
        });
        const toBusTrack = TrackDummy.create({ id: 't-bus', outputId: 'bus-1' });
        const toTrackTrack = TrackDummy.create({ id: 't-chain', outputId: 't-hw' });
        const orphanTrack = TrackDummy.create({ id: 't-orphan', outputId: 'ghost' });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({
                tracks: {
                    tracks: [hwTrack, busTrack, toBusTrack, toTrackTrack, orphanTrack],
                } as unknown as TrackStoreState,
            })
        );
        const stripsByTrack = new Map<string, OfflineTrackStrip>();
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: Track) => {
            const strip = makeStrip(track.id);
            stripsByTrack.set(track.id, strip);
            return Promise.resolve(strip);
        });

        await renderOffline(4);

        const masterGain = createdContexts[0]!.gains[0]!;

        expect(connectsThroughGains(stripsByTrack.get('t-hw')!.outputNode, masterGain)).toBe(true);
        expect(connectsThroughGains(stripsByTrack.get('bus-1')!.outputNode, masterGain)).toBe(true);
        expect(
            connectsThroughGains(stripsByTrack.get('t-bus')!.outputNode, stripsByTrack.get('bus-1')!.inputNode)
        ).toBe(true);
        expect(
            connectsThroughGains(stripsByTrack.get('t-chain')!.outputNode, stripsByTrack.get('t-hw')!.inputNode)
        ).toBe(true);
        expect(connectsThroughGains(stripsByTrack.get('t-orphan')!.outputNode, masterGain)).toBe(true);
    });

    it('routes a Toaster pad into its child strip and removes the duplicate parent dry copy', async () => {
        const parent = TrackDummy.create({
            id: 'toaster-parent',
            kind: 'folder',
            devices: [{ id: 'toaster-device', type: 'toaster', name: 'Toaster', bypassed: false, parameterValues: {} }],
        });
        const child = TrackDummy.create({ id: 'pad-child', kind: 'midi', parentId: parent.id, outputId: parent.id });
        const connectPadOutput = vi.fn<NonNullable<DeviceNodeEntry['strategy']['connectPadOutput']>>();
        const setPadDryRouted = vi.fn<NonNullable<DeviceNodeEntry['strategy']['setPadDryRouted']>>();
        const stripsByTrack = new Map<string, OfflineTrackStrip>();
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [parent, child] } as unknown as TrackStoreState })
        );
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: Track) => {
            const strip = makeStrip(track.id);
            Object.assign(strip.inputNode as unknown as object, { context: _ctx });
            if (track.id === parent.id) {
                const audioNode = {} as AudioNode;
                const node: DeviceNodeEntry['node'] = {
                    inputNode: audioNode,
                    outputNode: audioNode,
                    nodes: [audioNode],
                };
                strip.deviceEntries = [
                    {
                        deviceId: 'toaster-device',
                        deviceType: 'toaster',
                        contributesAudio: true,
                        node,
                        strategy: {
                            node,
                            acceptsNotes: true,
                            setParam: vi.fn<(name: string, value: number) => void>(),
                            resolveOfflineAutomation: () => null,
                            connectPadOutput,
                            setPadDryRouted,
                        },
                    },
                ];
            }
            stripsByTrack.set(track.id, strip);
            return Promise.resolve(strip);
        });

        await renderOffline(4);

        const padLeaf = connectPadOutput.mock.calls[0]?.[1] as unknown as FakeGain;
        expect(padLeaf.gain.value).toBe(1);
        expect(connectsThroughGains(padLeaf, stripsByTrack.get(child.id)!.inputNode)).toBe(true);
        expect(setPadDryRouted).toHaveBeenCalledWith(0, true);
        expect(
            connectsThroughGains(stripsByTrack.get(child.id)!.outputNode, stripsByTrack.get(parent.id)!.inputNode)
        ).toBe(true);
    });

    it('loads and wires a persisted sidechain route into compressor input one', async () => {
        const kick = TrackDummy.create({ id: 'kick' });
        const compressorDevice = {
            id: 'compressor-1',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
        } as never;
        const upstream = {
            id: 'upstream',
            type: 'builtin-compressor',
            name: 'Compressor',
            bypassed: false,
            parameterValues: {},
        };
        const bass = TrackDummy.create({ id: 'bass', devices: [upstream, compressorDevice] });
        const stripsByTrack = new Map<string, OfflineTrackStrip>();
        const sidechainInput = { numberOfInputs: 2 } as AudioNode;
        mocks.sidechainStore.value.routes = [
            {
                id: 'route-1',
                sourceTrackId: kick.id,
                targetTrackId: bass.id,
                targetDeviceId: 'compressor-1',
                targetParameterId: 'sc-comp-threshold',
                gain: 0.6,
                tap: 'post-fader',
            },
        ];
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [kick, bass] } as unknown as TrackStoreState })
        );
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: Track) => {
            const strip = makeStrip(track.id);
            if (track.id === bass.id) {
                const node: DeviceNodeEntry['node'] = {
                    inputNode: sidechainInput,
                    outputNode: sidechainInput,
                    nodes: [sidechainInput],
                };
                strip.deviceEntries = [
                    {
                        deviceId: 'compressor-1',
                        deviceType: 'builtin-sidechain-compressor',
                        contributesAudio: true,
                        node,
                        strategy: {
                            node,
                            acceptsNotes: false,
                            setParam: vi.fn<(name: string, value: number) => void>(),
                            resolveOfflineAutomation: () => null,
                        },
                    },
                ];
            }
            stripsByTrack.set(track.id, strip);
            return Promise.resolve(strip);
        });

        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<{ engine: 'web-audio/offline'; reason: string; degraded: false }>();
        mocks.selectOfflineRenderEngine.mockImplementation(() => {
            started.resolve();
            return resume.promise;
        });
        const rendering = renderOffline(4);
        await started.promise;
        upstream.type = 'builtin-gain';
        mocks.sidechainStore.value.routes = [];
        resume.resolve({ engine: 'web-audio/offline', reason: 'browser', degraded: false });
        await rendering;

        expect(createdContexts[0]!.audioWorklet.addModule).toHaveBeenCalledWith(
            '/audio/worklets/sidechain-compressor-processor.js'
        );
        const routeGain = createdContexts[0]!.gains[1]!;
        expect(routeGain.gain.value).toBe(1);
        // The key runs source → alignment delay → route gain → detector input,
        // so the source tap feeds the delay, not the gain directly.
        const keyDelay = createdContexts[0]!.delays[0]!;
        expect(keyDelay.delayTime.value).toBeCloseTo(0.006, 9);
        expect(stripsByTrack.get(kick.id)!.outputNode.connect).toHaveBeenCalledWith(keyDelay);
        expect(keyDelay.connect).toHaveBeenCalledWith(routeGain);
        const routeLeaf = vi.mocked(routeGain.connect).mock.calls[0]![0] as FakeGain;
        expect(routeLeaf.gain.value).toBe(1);
        expect(routeLeaf.connect).toHaveBeenCalledWith(sidechainInput, 0, 1);
    });

    it('wires a persisted sidechain key into the compressor input exactly once (no double-wire)', async () => {
        const kick = TrackDummy.create({ id: 'kick' });
        const bass = TrackDummy.create({
            id: 'bass',
            devices: [{ id: 'compressor-1', type: 'builtin-sidechain-compressor', bypassed: false } as never],
        });
        const sidechainInput = { numberOfInputs: 2 } as AudioNode;
        mocks.sidechainStore.value.routes = [
            {
                id: 'route-1',
                sourceTrackId: kick.id,
                targetTrackId: bass.id,
                targetDeviceId: 'compressor-1',
                targetParameterId: 'sc-comp-threshold',
                gain: 1,
                tap: 'pre-fader',
            },
        ];
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [kick, bass] } as unknown as TrackStoreState })
        );
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: Track) => {
            const strip = makeStrip(track.id);
            if (track.id === bass.id) {
                const node: DeviceNodeEntry['node'] = {
                    inputNode: sidechainInput,
                    outputNode: sidechainInput,
                    nodes: [sidechainInput],
                };
                strip.deviceEntries = [
                    {
                        deviceId: 'compressor-1',
                        deviceType: 'builtin-sidechain-compressor',
                        contributesAudio: true,
                        node,
                        strategy: {
                            node,
                            acceptsNotes: false,
                            setParam: vi.fn<(name: string, value: number) => void>(),
                            resolveOfflineAutomation: () => null,
                        },
                    },
                ];
            }
            return Promise.resolve(strip);
        });

        await renderOffline(4);

        // Web Audio sums parallel edges: a second key wire over the same route
        // would ~double the sidechain key amplitude (~+6 dB) and over-duck every
        // sidechained mixdown. Exactly one gain must feed the compressor's key
        // input (index 1).
        const keyEdges = createdContexts[0]!.gains.filter((gain) =>
            gain.connect.mock.calls.some((call) => call[0] === sidechainInput && call[1] === 0 && call[2] === 1)
        );
        expect(keyEdges).toHaveLength(1);
    });

    it('warns that ducking is lost when sidechain worklet preparation fails', async () => {
        const kick = TrackDummy.create({ id: 'kick' });
        const bass = TrackDummy.create({
            id: 'bass',
            devices: [{ id: 'compressor-1', type: 'builtin-sidechain-compressor', bypassed: false } as never],
        });
        mocks.sidechainStore.value.routes = [
            {
                id: 'route-1',
                sourceTrackId: kick.id,
                targetTrackId: bass.id,
                targetDeviceId: 'compressor-1',
                targetParameterId: 'sc-comp-threshold',
                gain: 1,
                tap: 'pre-fader',
            },
        ];
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [kick, bass] } as unknown as TrackStoreState })
        );
        mocks.addWorkletModule.mockRejectedValueOnce(new Error('worklets blocked'));
        const onWarning = vi.fn();

        await expect(renderOffline({ durationBeats: 4, onWarning })).resolves.toBe(renderedBuffer);

        expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('ducking is lost'));
        expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('worklets blocked'));
    });

    it('prepares the sidechain worklet for an unkeyed compressor so it renders as live does', async () => {
        const bass = TrackDummy.create({
            id: 'bass',
            devices: [{ id: 'compressor-1', type: 'builtin-sidechain-compressor', bypassed: false } as never],
        });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [bass] } as unknown as TrackStoreState })
        );

        await renderOffline(4);

        expect(mocks.addWorkletModule).toHaveBeenCalledWith('/audio/worklets/sidechain-compressor-processor.js');
    });

    it('does not prepare the sidechain worklet when its only compressor is bypassed', async () => {
        const bass = TrackDummy.create({
            id: 'bass',
            devices: [{ id: 'compressor-1', type: 'builtin-sidechain-compressor', bypassed: true } as never],
        });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [bass] } as unknown as TrackStoreState })
        );

        await renderOffline(4);

        expect(mocks.addWorkletModule).not.toHaveBeenCalled();
    });

    it('wires sends from the right tap with a clamped level and drops sends to unknown buses', async () => {
        const deviceBusTrack = TrackDummy.create({
            id: 'device-bus',
            kind: 'bus',
            devices: [{ id: 'return-fx', type: 'builtin-gain', name: 'Gain', bypassed: false, parameterValues: {} }],
        });
        const ordinaryBusTrack = TrackDummy.create({ id: 'ordinary-bus', kind: 'bus' });
        const sender = TrackDummy.create({
            id: 't-send',
            sends: [
                { busId: 'device-bus', level: 2, preFader: true },
                { busId: 'ordinary-bus', level: 0.4, preFader: false },
                { busId: 'missing-bus', level: 1, preFader: false },
            ] as Track['sends'],
        });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({
                tracks: { tracks: [deviceBusTrack, ordinaryBusTrack, sender] } as unknown as TrackStoreState,
            })
        );
        const stripsByTrack = new Map<string, OfflineTrackStrip>();
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: Track) => {
            const strip = makeStrip(track.id);
            stripsByTrack.set(track.id, strip);
            return Promise.resolve(strip);
        });

        await renderOffline(4);

        const senderStrip = stripsByTrack.get('t-send')!;
        const preFaderSendGain = vi.mocked(senderStrip.preFaderTap.connect).mock.calls[0]![0] as unknown as FakeGain;
        const postFaderSendGain = createdContexts[0]!.gains.filter((gain) => gain.gain.value === 0.4);
        expect(postFaderSendGain).toHaveLength(1);

        expect(preFaderSendGain.gain.value).toBe(1); // clamped from 2
        expect(senderStrip.preFaderTap.connect).toHaveBeenCalledWith(preFaderSendGain);
        expect(connectsThroughGains(preFaderSendGain, stripsByTrack.get('device-bus')!.inputNode)).toBe(true);

        expect(postFaderSendGain[0]!.gain.value).toBe(0.4);
        expect(senderStrip.outputNode.connect).toHaveBeenCalledWith(postFaderSendGain[0]);
        expect(connectsThroughGains(postFaderSendGain[0], stripsByTrack.get('ordinary-bus')!.inputNode)).toBe(true);

        const senderSchedule = mocks.scheduleTrackClips.mock.calls.find(([input]) => input.track.id === sender.id)?.[0];
        expect(senderSchedule?.sendAutomationParams?.get('send:device-bus')).toBe(preFaderSendGain.gain);
        expect(senderSchedule?.sendAutomationParams?.get('send:ordinary-bus')).toBe(postFaderSendGain[0]!.gain);
        expect(senderSchedule?.sendAutomationParams?.has('send:missing-bus')).toBe(false);
    });

    it('builds strips for muted tracks to keep routing alive but never schedules their clips', async () => {
        const audible = TrackDummy.create({ id: 't-live' });
        const muted = TrackDummy.create({ id: 't-muted', muted: true });
        const disabled = TrackDummy.create({ id: 't-disabled', disabled: true });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [audible, muted, disabled] } as unknown as TrackStoreState })
        );

        await renderOffline(4);

        // Disabled tracks get no strip at all; muted tracks get one.
        expect(mocks.createOfflineTrackStrip).toHaveBeenCalledTimes(2);
        expect(mocks.scheduleTrackClips).toHaveBeenCalledTimes(1);
        const scheduledTrack = mocks.scheduleTrackClips.mock.calls[0]![0].track;
        expect(scheduledTrack.id).toBe('t-live');
        expect(mocks.schedulePendingSuspends).toHaveBeenCalledTimes(1);
    });

    it('fails the export when the backend refuses to build a strip, rather than dropping the track', async () => {
        const track = TrackDummy.create({ id: 't-a' });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [track] } as unknown as TrackStoreState })
        );
        mocks.refusedCommandKind = 'create-track-strip';

        // The alternative is what this guards against: no strip, `continue`,
        // and a file silently missing a track the user can hear is gone only
        // by listening to it.
        await expect(renderOffline(4)).rejects.toThrow(/refused to build the strip/);
        expect(mocks.renderWithTimeout).not.toHaveBeenCalled();
    });

    it('fails the export when the backend refuses to route a strip, rather than rendering it silent', async () => {
        const track = TrackDummy.create({ id: 't-a' });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [track] } as unknown as TrackStoreState })
        );
        mocks.refusedCommandKind = 'set-track-output';

        // Worse than a missing strip: the strip exists and nothing reaches it,
        // so every downstream check still sees a well-formed graph.
        await expect(renderOffline(4)).rejects.toThrow(/refused to route the output and sends/);
        expect(mocks.renderWithTimeout).not.toHaveBeenCalled();
    });

    it('reports scheduling progress up to 50% and completion at 100%', async () => {
        const trackA = TrackDummy.create({ id: 't-a' });
        const trackB = TrackDummy.create({ id: 't-b' });
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [trackA, trackB] } as unknown as TrackStoreState })
        );
        const onProgress = vi.fn();

        await renderOffline({ durationBeats: 4, onProgress });

        expect(onProgress).toHaveBeenCalledWith(0.25);
        expect(onProgress).toHaveBeenCalledWith(0.5);
        expect(onProgress).toHaveBeenLastCalledWith(1);
    });

    it('holds the render lock while active and releases it when the render fails', async () => {
        let resolveRender: ((buffer: AudioBuffer) => void) | undefined;
        mocks.renderWithTimeout.mockImplementation(
            () =>
                new Promise<AudioBuffer>((resolve) => {
                    resolveRender = resolve;
                })
        );

        const inFlight = renderOffline(4);
        await vi.waitFor(() => expect(mocks.renderWithTimeout).toHaveBeenCalledTimes(1));

        // A second export while one is active must be refused.
        await expect(renderOffline(4)).rejects.toThrow(/already in progress/);

        resolveRender!(renderedBuffer);
        await expect(inFlight).resolves.toBe(renderedBuffer);

        // A failing render must still release the lock for the next attempt.
        mocks.renderWithTimeout.mockRejectedValueOnce(new Error('render timed out'));
        await expect(renderOffline(4)).rejects.toThrow('render timed out');

        mocks.renderWithTimeout.mockResolvedValue(renderedBuffer);
        await expect(renderOffline(4)).resolves.toBe(renderedBuffer);
    });

    it('keeps a soloed destination sidechain key wired pre-fader while muting source direct output and gating unrelated sends', async () => {
        const kick = TrackDummy.create({
            id: 'kick',
            sends: [{ busId: 'reverb', level: 0.5, preFader: false }],
        });
        const bass = TrackDummy.create({
            id: 'bass',
            soloed: true,
            devices: [{ id: 'compressor-1', type: 'builtin-sidechain-compressor', bypassed: false } as never],
        });
        const reverb = TrackDummy.create({ id: 'reverb', kind: 'bus', soloSafe: true });
        const sidechainInput = { numberOfInputs: 2 } as AudioNode;
        mocks.sidechainStore.value.routes = [
            {
                id: 'route-1',
                sourceTrackId: kick.id,
                targetTrackId: bass.id,
                targetDeviceId: 'compressor-1',
                targetParameterId: 'sc-comp-threshold',
                gain: 1,
                tap: 'pre-fader',
            },
        ];
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [kick, bass, reverb] } as unknown as TrackStoreState })
        );
        const stripsByTrack = new Map<string, OfflineTrackStrip>();
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: Track) => {
            const strip = makeStrip(track.id);
            if (track.id === bass.id) {
                const node: DeviceNodeEntry['node'] = {
                    inputNode: sidechainInput,
                    outputNode: sidechainInput,
                    nodes: [sidechainInput],
                };
                strip.deviceEntries = [
                    {
                        deviceId: 'compressor-1',
                        deviceType: 'builtin-sidechain-compressor',
                        contributesAudio: true,
                        node,
                        strategy: {
                            node,
                            acceptsNotes: false,
                            setParam: vi.fn<(name: string, value: number) => void>(),
                            resolveOfflineAutomation: () => null,
                        },
                    },
                ];
            }
            stripsByTrack.set(track.id, strip);
            return Promise.resolve(strip);
        });

        await renderOffline(4);

        expect(mocks.scheduleTrackClips.mock.calls.map(([input]) => input.track.id)).toContain('kick');
        const kickStrip = stripsByTrack.get('kick')!;
        expect(connectsThroughGains(kickStrip.outputNode, createdContexts[0]!.destination)).toBe(false);
        expect(kickStrip.preFaderTap.connect).toHaveBeenCalledWith(createdContexts[0]!.delays[0]);
        const keyEdge = createdContexts[0]!.gains.find((gain) =>
            gain.connect.mock.calls.some((call) => call[0] === sidechainInput && call[1] === 0 && call[2] === 1)
        );
        expect(keyEdge).toBeDefined();
        const reverbStrip = stripsByTrack.get('reverb')!;
        expect(connectsThroughGains(kickStrip.outputNode, reverbStrip.inputNode)).toBe(false);
    });

    it('schedules a muted frozen pre-fader sidechain source so its preFaderTap feeds the compressor key', async () => {
        const kick = TrackDummy.create({
            id: 'kick-frozen',
            muted: true,
            frozen: true,
            frozenBufferId: 'frozen-kick-buf',
        });
        const bass = TrackDummy.create({
            id: 'bass',
            devices: [{ id: 'compressor-1', type: 'builtin-sidechain-compressor', bypassed: false } as never],
        });
        const sidechainInput = { numberOfInputs: 2 } as AudioNode;
        mocks.sidechainStore.value.routes = [
            {
                id: 'route-frozen-key',
                sourceTrackId: kick.id,
                targetTrackId: bass.id,
                targetDeviceId: 'compressor-1',
                targetParameterId: 'sc-comp-threshold',
                gain: 1,
                tap: 'pre-fader',
            },
        ];
        mocks.resolveRenderContext.mockReturnValue(
            makeContext({ tracks: { tracks: [kick, bass] } as unknown as TrackStoreState })
        );
        const stripsByTrack = new Map<string, OfflineTrackStrip>();
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, track: Track) => {
            const strip = makeStrip(track.id);
            if (track.id === bass.id) {
                const node: DeviceNodeEntry['node'] = {
                    inputNode: sidechainInput,
                    outputNode: sidechainInput,
                    nodes: [sidechainInput],
                };
                strip.deviceEntries = [
                    {
                        deviceId: 'compressor-1',
                        deviceType: 'builtin-sidechain-compressor',
                        contributesAudio: true,
                        node,
                        strategy: {
                            node,
                            acceptsNotes: false,
                            setParam: vi.fn<(name: string, value: number) => void>(),
                            resolveOfflineAutomation: () => null,
                        },
                    },
                ];
            }
            stripsByTrack.set(track.id, strip);
            return Promise.resolve(strip);
        });

        await renderOffline(4);

        expect(mocks.scheduleTrackClips.mock.calls.map(([input]) => input.track.id)).toEqual(['bass', 'kick-frozen']);
        const kickStrip = stripsByTrack.get('kick-frozen')!;
        expect(kickStrip.preFaderTap.connect).toHaveBeenCalledWith(createdContexts[0]!.delays[0]);
    });
});
