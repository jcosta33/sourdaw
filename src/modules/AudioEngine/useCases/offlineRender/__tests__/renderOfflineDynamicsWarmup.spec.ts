import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { type AutomationStoreState } from '#/modules/Automation/stores';
import { LEGACY_MIDI_PROBABILITY_SEED, type MidiStoreState } from '#/modules/MIDI/stores';
import { type TransportState } from '#/modules/Transport/stores';

import { COMPRESSOR_AUTO_MAKEUP_TWIN_NODE } from '../../../models/DeviceParamLaws';
import { offlineDeviceParameterLawState } from '../../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflineDeviceParameterLaw } from '../../configureOfflineDeviceParameterLaw';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { executeOfflineRender } from '../executeOfflineRender';
import { type OfflineRenderContext } from '../resolveRenderContext';
import { type OfflineTrackStrip } from '../types';

registerDeviceEnginePorts();

const SAMPLE_RATE = 48_000;
const REGION_SECONDS = 1;
const OUTPUT_FRAMES = REGION_SECONDS * SAMPLE_RATE;
const WARMUP_SECONDS = 0.1;
const WARMUP_FRAMES = Math.round(WARMUP_SECONDS * SAMPLE_RATE);
// Built-in Compressor and Limiter carry Blink's 6 ms (288-frame @ 48 kHz) lookahead latency,
// so a musician export prints that compensation head alongside the 100 ms warmup.
const COMPRESSOR_LOOKAHEAD_FRAMES = 288;
const CLIP_LEVEL = 0.5;

const mocks = vi.hoisted(() => ({
    resolveRenderContext: vi.fn(),
    selectOfflineRenderEngine: vi.fn(),
    createOfflineTrackStrip: vi.fn(),
    buffers: new Map<string, AudioBuffer>(),
    automationLanes: [] as NonNullable<AutomationStoreState>['lanes'],
    maxOfflineFrames: null as number | null,
}));

vi.mock('../../../repositories/clampRenderFrameCount', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../repositories/clampRenderFrameCount')>();
    return {
        ...actual,
        get MAX_OFFLINE_FRAMES() {
            return mocks.maxOfflineFrames ?? actual.MAX_OFFLINE_FRAMES;
        },
    };
});
vi.mock('../../../stores/audioBufferCache', () => ({
    audioBufferCache: {
        get: (id: string) => mocks.buffers.get(id),
        has: (id: string) => mocks.buffers.has(id),
        readRuntimeMaterialPublication: () => undefined,
    },
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return {
        ...actual,
        automationStore: {
            get value() {
                return { lanes: mocks.automationLanes };
            },
        },
    };
});
vi.mock('#/modules/Routing/stores', () => ({
    clapAuxReturnKey: () => 'null',
    getClapAuxReturns: () => [],
    readPersistedClapAuxReturn: () => undefined,
    isClapAuxReturn: vi.fn(() => false),
    isPersistedClapAuxReturn: () => false,
    readClapAuxReturn: () => null,
    readClapAuxReturnWitness: vi.fn(() => undefined),
    sidechainStore: { value: { routes: [] } },
}));
vi.mock('../selectOfflineRenderEngine', () => ({
    selectOfflineRenderEngine: mocks.selectOfflineRenderEngine,
}));
vi.mock('../resolveRenderContext', () => ({
    resolveRenderContext: mocks.resolveRenderContext,
}));
vi.mock('../createOfflineTrackStrip', () => ({
    createOfflineTrackStrip: mocks.createOfflineTrackStrip,
}));

type ScheduledCall = { value: number; time: number; order: number };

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

let callSequence = 0;

function makeParam(initialValue = 1) {
    const calls: ScheduledCall[] = [];
    const param = {
        value: initialValue,
        calls,
        setValueAtTime: vi.fn((value: number, time: number) => {
            calls.push({ value, time, order: ++callSequence });
        }),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
        setTargetAtTime: vi.fn(),
    };
    return param;
}

function makeFakeCompressor(attack: number, release: number) {
    return {
        attack: makeParam(attack),
        release: makeParam(release),
        threshold: makeParam(0),
        ratio: makeParam(1),
        knee: makeParam(0),
        connect: vi.fn(),
        disconnect: vi.fn(),
    };
}

type StartedSource = { buffer: AudioBuffer | null; when: number; offset: number; duration: number };

const createdContextFrames: number[] = [];
let lastCreatedContext: RecordingOfflineAudioContext | null = null;

class RecordingOfflineAudioContext {
    readonly destination = {};
    readonly audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
    readonly sampleRate: number;
    readonly currentTime = 0;
    private readonly frames: number;
    readonly started: StartedSource[] = [];

    constructor(_channels: number, frames: number, sampleRate: number) {
        this.frames = frames;
        this.sampleRate = sampleRate;
        createdContextFrames.push(frames);
        lastCreatedContext = this;
    }

    createBufferSource() {
        const source: { buffer: AudioBuffer | null } & Record<string, unknown> = {
            buffer: null,
            playbackRate: makeParam(1),
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: (when: number, offset = 0, duration = Infinity) => {
                this.started.push({ buffer: source.buffer, when, offset, duration });
            },
        };
        return source;
    }

    createGain() {
        return { gain: makeParam(1), connect: vi.fn(), disconnect: vi.fn() };
    }

    createDelay() {
        return { delayTime: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
    }

    startRendering(): Promise<AudioBuffer> {
        const output = new AudioBuffer({ length: this.frames, numberOfChannels: 2, sampleRate: this.sampleRate });
        for (const { buffer, when, offset, duration } of this.started) {
            if (!buffer) {
                continue;
            }
            const source = buffer.getChannelData(0);
            const first = Math.round(when * this.sampleRate);
            const sourceFirst = Math.round(offset * this.sampleRate);
            const count = Math.min(Math.round(duration * this.sampleRate), source.length - sourceFirst);
            for (let index = 0; index < count && first + index < this.frames; index++) {
                output.getChannelData(0)[first + index] = source[sourceFirst + index]!;
            }
        }
        return Promise.resolve(output);
    }
}

function makeCompressorEntry(
    deviceId: string,
    deviceType: 'builtin-compressor' | 'builtin-limiter',
    attack: number,
    release: number,
    withTwin = true
) {
    const main = makeFakeCompressor(attack, release);
    const twin = withTwin ? makeFakeCompressor(attack, release) : undefined;
    const namedNodes: Record<string, AudioNode> = {};
    if (deviceType === 'builtin-limiter') {
        namedNodes.comp = main as unknown as AudioNode;
    }
    if (twin) {
        namedNodes[COMPRESSOR_AUTO_MAKEUP_TWIN_NODE] = twin as unknown as AudioNode;
    }
    const entry = {
        deviceId,
        deviceType,
        contributesAudio: true,
        node: {
            inputNode: main as unknown as AudioNode,
            outputNode: main as unknown as AudioNode,
            nodes: [main as unknown as AudioNode],
            namedNodes,
        },
        strategy: {
            resolveOfflineAutomation: (paramId: string) => {
                if (deviceType === 'builtin-compressor' && paramId === 'comp-attack') {
                    return {
                        kind: 'audioParam' as const,
                        targets: [{ audioParam: main.attack as unknown as AudioParam, scale: 1 / 1000, offset: 0 }],
                    };
                }
                if (deviceType === 'builtin-compressor' && paramId === 'comp-release') {
                    return {
                        kind: 'audioParam' as const,
                        targets: [{ audioParam: main.release as unknown as AudioParam, scale: 1 / 1000, offset: 0 }],
                    };
                }
                return null;
            },
            dispose: vi.fn(),
        },
    } as unknown as DeviceNodeEntry;
    return { entry, main, twin };
}

function makeStrip(trackId: string, deviceEntries: DeviceNodeEntry[] = []): OfflineTrackStrip {
    const makeNode = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: makeParam(1) });
    return {
        trackId,
        inputNode: makeNode() as unknown as GainNode,
        preFaderTap: makeNode() as unknown as GainNode,
        faderNode: makeNode() as unknown as GainNode,
        vcaGainNode: makeNode() as unknown as GainNode,
        postFaderGain: makeNode() as unknown as GainNode,
        panNode: {
            connect: vi.fn(),
            disconnect: vi.fn(),
            pan: makeParam(0),
        } as unknown as StereoPannerNode,
        outputNode: makeNode() as unknown as GainNode,
        deviceEntries,
    };
}

function makeTrack(overrides: Partial<Track> & Pick<Track, 'id'>): Track {
    return {
        name: overrides.id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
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
    };
}

const emptyMidi: NonNullable<MidiStoreState> = {
    probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
};

function makeContext(tracks: readonly Track[]): OfflineRenderContext {
    return {
        tracks: { tracks } as unknown as TrackStoreState,
        midi: emptyMidi,
        transport: { masterGain: 100 } as TransportState,
        defaultTempo: 60,
        changes: [],
        startBeat: 0,
        durationSeconds: REGION_SECONDS,
        regionEndSeconds: REGION_SECONDS,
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
    };
}

function makeClipTrack(devices: Track['devices'], id = 'track-1'): Track {
    return makeTrack({
        id,
        devices,
        clips: [
            {
                id: `clip-${id}`,
                trackId: id,
                name: 'Tone',
                type: 'audio',
                startBeat: 0,
                endBeat: REGION_SECONDS,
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
}

function soundingSpan(buffer: Pick<AudioBuffer, 'getChannelData'>): { first: number; last: number } | null {
    const samples = buffer.getChannelData(0);
    const first = samples.findIndex((sample) => sample === CLIP_LEVEL);
    if (first < 0) {
        return null;
    }
    return { first, last: samples.findLastIndex((sample) => sample === CLIP_LEVEL) };
}

const exportOptions = { durationBeats: REGION_SECONDS, sampleRate: SAMPLE_RATE, tailSeconds: 0 };

const previousParameterLaw = { ...offlineDeviceParameterLawState };

describe('offline render warms up built-in dynamics compressors before beat 0', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        callSequence = 0;
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflineDeviceParameterLaw({
            isAutomatable: ({ deviceType, paramId }) =>
                deviceType === 'builtin-compressor' && (paramId === 'comp-attack' || paramId === 'comp-release'),
            clampValue: ({ value }) => value,
            quantiseValue: ({ value }) => value,
            acceptsExternalPluginParameter: () => false,
            clampExternalPluginValue: ({ value }) => value,
        });
        createdContextFrames.length = 0;
        lastCreatedContext = null;
        mocks.automationLanes = [];
        mocks.maxOfflineFrames = null;
        vi.stubGlobal('AudioBuffer', SnapshotAudioBuffer);
        vi.stubGlobal('OfflineAudioContext', RecordingOfflineAudioContext);
        const pcm = new AudioBuffer({ length: OUTPUT_FRAMES, numberOfChannels: 1, sampleRate: SAMPLE_RATE });
        pcm.getChannelData(0).fill(CLIP_LEVEL);
        mocks.buffers.set('pcm', pcm);
        mocks.selectOfflineRenderEngine.mockResolvedValue({
            engine: 'web-audio/offline',
            reason: 'browser',
            degraded: false,
        });
    });

    afterEach(() => {
        Object.assign(offlineDeviceParameterLawState, previousParameterLaw);
        mocks.maxOfflineFrames = null;
        mocks.buffers.clear();
        vi.unstubAllGlobals();
    });

    it('adds 100 ms warmup frames, primes attack/release on main and twin, shifts clips, and crops the head', async () => {
        const comp = makeCompressorEntry('comp-1', 'builtin-compressor', 0.01, 0.1, true);
        const track = makeClipTrack([
            {
                id: 'comp-1',
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: false,
                parameterValues: { 'comp-attack': 10, 'comp-release': 100, 'comp-auto-makeup': 0 },
            },
        ]);
        mocks.resolveRenderContext.mockReturnValue(makeContext([track]));
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, t: Track) =>
            Promise.resolve(makeStrip(t.id, t.id === track.id ? [comp.entry] : []))
        );

        const rendered = await executeOfflineRender(() => captureOfflineRenderInput(exportOptions));

        expect(createdContextFrames).toEqual([OUTPUT_FRAMES + COMPRESSOR_LOOKAHEAD_FRAMES + WARMUP_FRAMES]);
        expect(rendered.length).toBe(OUTPUT_FRAMES);
        expect(lastCreatedContext?.started).toHaveLength(1);
        expect(lastCreatedContext!.started[0]!.when).toBeCloseTo(WARMUP_SECONDS, 9);

        for (const node of [comp.main, comp.twin!]) {
            const restoreAttack = node.attack.calls.find((call) => call.time === WARMUP_SECONDS);
            const primeAttack = node.attack.calls.find((call) => call.time === 0);
            expect(restoreAttack?.value).toBe(0.01);
            expect(primeAttack?.value).toBe(1);
            expect(restoreAttack!.order).toBeLessThan(primeAttack!.order);

            const restoreRelease = node.release.calls.find((call) => call.time === WARMUP_SECONDS);
            const primeRelease = node.release.calls.find((call) => call.time === 0);
            expect(restoreRelease?.value).toBe(0.1);
            expect(primeRelease?.value).toBe(0);
            expect(restoreRelease!.order).toBeLessThan(primeRelease!.order);
        }
    });

    it('lets beat-0 automation override static restore at warmupSeconds while keeping t=0 primed', async () => {
        const comp = makeCompressorEntry('comp-1', 'builtin-compressor', 0.01, 0.1, false);
        const track = makeClipTrack([
            {
                id: 'comp-1',
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: false,
                parameterValues: { 'comp-attack': 10, 'comp-release': 100 },
            },
        ]);
        mocks.automationLanes = [
            {
                id: 'lane-attack',
                trackId: track.id,
                parameterId: 'comp-1:comp-attack',
                parameterName: 'Attack',
                points: [{ beat: 0, value: 25, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0.1,
                maxValue: 100,
            },
        ];
        mocks.resolveRenderContext.mockReturnValue(makeContext([track]));
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, t: Track) =>
            Promise.resolve(makeStrip(t.id, t.id === track.id ? [comp.entry] : []))
        );

        await executeOfflineRender(() => captureOfflineRenderInput(exportOptions));

        const atWarmup = comp.main.attack.calls.filter((call) => Math.abs(call.time - WARMUP_SECONDS) < 1e-9);
        const atZero = comp.main.attack.calls.filter((call) => call.time === 0);
        // Last write at warmupSeconds wins in Web Audio; automation must overwrite the 0.01 static restore.
        expect(atWarmup.length).toBeGreaterThanOrEqual(2);
        expect(atWarmup.at(-1)?.value).toBeCloseTo(0.025, 6);
        // Last write at t=0 wins; warmup priming must overwrite the automation seed.
        expect(atZero.at(-1)?.value).toBe(1);
    });

    it('shifts a frozen track buffer by warmupDelaySeconds when another track has an active limiter', async () => {
        const lim = makeCompressorEntry('lim-1', 'builtin-limiter', 0.001, 0.1, false);
        const limiterTrack = makeTrack({
            id: 'limiter-track',
            devices: [{ id: 'lim-1', name: 'Limiter', type: 'builtin-limiter', bypassed: false, parameterValues: {} }],
        });
        const frozenTrack = makeTrack({
            id: 'frozen-track',
            frozen: true,
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-pcm', sourceSignature: 'sig' },
            clips: [
                {
                    id: 'frozen-clip',
                    trackId: 'frozen-track',
                    name: 'Frozen',
                    type: 'audio',
                    startBeat: 0,
                    endBeat: REGION_SECONDS,
                    audioBufferId: 'frozen-pcm',
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                },
            ],
        });
        const frozenPcm = new AudioBuffer({ length: OUTPUT_FRAMES, numberOfChannels: 1, sampleRate: SAMPLE_RATE });
        frozenPcm.getChannelData(0).fill(CLIP_LEVEL);
        mocks.buffers.set('frozen-pcm', frozenPcm);

        mocks.resolveRenderContext.mockReturnValue(makeContext([limiterTrack, frozenTrack]));
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, t: Track) =>
            Promise.resolve(makeStrip(t.id, t.id === limiterTrack.id ? [lim.entry] : []))
        );

        const rendered = await executeOfflineRender(() => captureOfflineRenderInput(exportOptions));

        expect(createdContextFrames).toEqual([OUTPUT_FRAMES + COMPRESSOR_LOOKAHEAD_FRAMES + WARMUP_FRAMES]);
        expect(rendered.length).toBe(OUTPUT_FRAMES);
        expect(lastCreatedContext?.started).toHaveLength(1);
        expect(lastCreatedContext!.started[0]!.when).toBeCloseTo(WARMUP_SECONDS, 9);
        expect(lim.main.attack.calls.find((call) => call.time === 0)?.value).toBe(1);
        expect(lim.main.release.calls.find((call) => call.time === 0)?.value).toBe(0);
    });

    it('adds zero warmup frames when no compressor or limiter is active or all are bypassed', async () => {
        const bypassedTrack = makeClipTrack([
            {
                id: 'comp-bypassed',
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: true,
                parameterValues: { 'comp-attack': 10, 'comp-release': 100 },
            },
        ]);
        mocks.resolveRenderContext.mockReturnValue(makeContext([bypassedTrack]));
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, t: Track) =>
            Promise.resolve(makeStrip(t.id))
        );

        const rendered = await executeOfflineRender(() => captureOfflineRenderInput(exportOptions));

        expect(createdContextFrames).toEqual([OUTPUT_FRAMES]);
        expect(rendered.length).toBe(OUTPUT_FRAMES);
        expect(soundingSpan(rendered)).toEqual({ first: 0, last: OUTPUT_FRAMES - 1 });
    });

    it('shifts VCA automation by warmupDelaySeconds when a compressor is active', async () => {
        const comp = makeCompressorEntry('comp-1', 'builtin-compressor', 0.01, 0.1, false);
        const vcaTrack = makeTrack({
            id: 'vca-1',
            kind: 'vca',
            gain: 1,
        });
        const memberTrack = makeClipTrack(
            [
                {
                    id: 'comp-1',
                    name: 'Compressor',
                    type: 'builtin-compressor',
                    bypassed: false,
                    parameterValues: { 'comp-attack': 10, 'comp-release': 100 },
                },
            ],
            'member-1'
        );
        memberTrack.vcaGroupId = 'vca-1';
        mocks.automationLanes = [
            {
                id: 'lane-vca-gain',
                trackId: vcaTrack.id,
                parameterId: 'gain',
                parameterName: 'Volume',
                points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ];
        const strips = new Map<string, OfflineTrackStrip>();
        mocks.resolveRenderContext.mockReturnValue(makeContext([vcaTrack, memberTrack]));
        mocks.createOfflineTrackStrip.mockImplementation((_ctx: OfflineAudioContext, t: Track) => {
            const strip = makeStrip(t.id, t.id === memberTrack.id ? [comp.entry] : []);
            strips.set(t.id, strip);
            return Promise.resolve(strip);
        });

        await executeOfflineRender(() => captureOfflineRenderInput(exportOptions));

        const vcaGainParam = strips.get(memberTrack.id)!.vcaGainNode.gain as unknown as ReturnType<typeof makeParam>;
        expect(vcaGainParam.calls.some((call) => Math.abs(call.time - WARMUP_SECONDS) < 1e-9)).toBe(true);
    });
});
