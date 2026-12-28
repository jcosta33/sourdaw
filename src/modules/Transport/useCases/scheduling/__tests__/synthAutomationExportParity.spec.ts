import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureOfflineRenderProjections } from '#/app/configureOfflineRenderProjections';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Clip, type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    getAutomationDeviceDescriptor,
    getSynthParamsForTrack,
    resolveClipsWithComping,
} from '#/modules/Arrangement/useCases';
import {
    ensureTrackStrip,
    getAudioContext,
    getCompensationDelay,
    getCurrentTime,
    renderTrackSubgraphOffline,
} from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import {
    buildOfflineModulatorPlans,
    isRecordingAutomation,
    setModulationDependencies,
} from '#/modules/Automation/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { getSynthParamsFromDevices, scheduleAutomatedNote } from '#/modules/Synth/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { beatAtSecondsFromAnchor } from '../../playheadScheduler/beatAtSecondsFromAnchor';
import { disposePlayheadScheduler } from '../../playheadScheduler/disposePlayheadScheduler';
import { projectPpqEndpoints } from '../../projectPpqEndpoints';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

configureOfflineRenderProjections();
registerDeviceEnginePorts();

// One project, scheduled by the live scheduler and by the offline render. The lane rule, the lane evaluation
// and the built-in synth voice are the real ones; the doubles are the project stores and Web Audio.
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: { value: { tracks: [] }, subscribe: () => () => undefined },
    persistDeviceParam: vi.fn(),
    resolveEligibleDeviceWriteTarget: vi.fn(),
}));
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/stores')>()),
    automationStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    const { automationStore: lanes } = await import('#/modules/Automation/stores');
    return {
        ...actual,
        // The real evaluation, reading the lanes of this spec's store double.
        getAutomationValueAtBeat: (laneId: string, beat: number) =>
            actual.getAutomationValueAtBeat(laneId, beat, new Set(), lanes.value?.lanes ?? []),
        createOfflineAutomationEvaluator: () => actual.createOfflineAutomationEvaluator(lanes.value?.lanes ?? []),
        isRecordingAutomation: vi.fn(() => false),
    };
});
vi.mock('../../../stores/tempoMapStore', () => ({ tempoMapStore: { value: { changes: [] } } }));
vi.mock('../../../stores/timeSignatureMapStore', () => ({ timeSignatureMapStore: { value: { changes: [] } } }));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    resolveClipsWithComping: vi.fn(),
    getSynthParamsForTrack: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    registerScheduledSource: vi.fn(),
    getCompensationDelay: vi.fn(),
    ensureTrackStrip: vi.fn(),
    getCurrentTime: vi.fn(),
    getAudioContext: vi.fn(),
    stopAllScheduled: vi.fn(),
    stopAudioRecording: vi.fn(),
    cancelTrackAutomationRamps: vi.fn(),
}));
vi.mock('#/modules/Synth/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Synth/useCases')>();
    return { ...actual, scheduleAutomatedNote: vi.fn(actual.scheduleAutomatedNote) };
});

type ParamEvent = { method: string; value: number; time: number };

function makeParam() {
    const events: ParamEvent[] = [];
    return {
        events,
        // As Web Audio does: every event at or after the time goes.
        cancelScheduledValues: (time: number) => {
            const kept = events.filter((event) => event.time < time);
            events.splice(0, events.length, ...kept);
        },
        set value(value: number) {
            events.push({ method: 'value', value, time: -1 });
        },
        setValueAtTime: (value: number, time: number) => events.push({ method: 'setValueAtTime', value, time }),
        linearRampToValueAtTime: (value: number, time: number) =>
            events.push({ method: 'linearRampToValueAtTime', value, time }),
        exponentialRampToValueAtTime: (value: number, time: number) =>
            events.push({ method: 'exponentialRampToValueAtTime', value, time }),
    };
}

type FakeParam = ReturnType<typeof makeParam>;

function makeNode() {
    const outputs: unknown[] = [];
    return { outputs, connect: (destination: unknown) => outputs.push(destination), disconnect: () => {} };
}

function makeSource() {
    return { ...makeNode(), start: () => {}, stop: () => {}, onended: null as null | (() => void) };
}

type FakeNode = ReturnType<typeof makeNode>;
type FakeGain = FakeNode & { gain: FakeParam };

function makeGraph() {
    const filters: (FakeNode & { frequency: FakeParam; Q: FakeParam })[] = [];
    const oscillators: (FakeNode & { frequency: FakeParam; detune: FakeParam })[] = [];
    const panners: { pan: FakeParam }[] = [];
    const factories = {
        createGain: () => ({ ...makeNode(), gain: makeParam() }),
        createOscillator: () => {
            const node = { ...makeSource(), type: 'sine', frequency: makeParam(), detune: makeParam() };
            oscillators.push(node);
            return node;
        },
        createBiquadFilter: () => {
            const node = { ...makeNode(), type: 'lowpass', frequency: makeParam(), Q: makeParam() };
            filters.push(node);
            return node;
        },
        createBufferSource: makeSource,
    };
    return { factories, filters, oscillators, panners };
}

let graph = makeGraph();
let now = 0;

class FakeStereoPanner {
    pan = makeParam();
    constructor() {
        graph.panners.push(this);
    }
    connect() {}
    disconnect() {}
}

class FakeAudioBuffer {
    readonly sampleRate: number;
    readonly length: number;
    readonly numberOfChannels: number;
    readonly duration: number;
    private readonly channels: Float32Array[];
    constructor(options: { length: number; sampleRate: number; numberOfChannels?: number }) {
        this.sampleRate = options.sampleRate;
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels ?? 1;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(options.length));
    }
    getChannelData(channel: number): Float32Array {
        return this.channels[channel]!;
    }
}

/** The render context: the same voice nodes, plus what a track strip and the render kernel ask for. */
class FakeOfflineContext {
    readonly currentTime = 0;
    readonly destination = makeNode();
    constructor(
        readonly numberOfChannels: number,
        readonly length: number,
        readonly sampleRate: number
    ) {
        Object.assign(this, graph.factories);
    }
    createStereoPanner() {
        return { ...makeNode(), pan: makeParam() };
    }
    suspend(): Promise<void> {
        return Promise.resolve();
    }
    resume(): Promise<void> {
        return Promise.resolve();
    }
    startRendering() {
        return Promise.resolve(new FakeAudioBuffer(this));
    }
}

const synthDescriptor = getAutomationDeviceDescriptor('builtin-synth')!;

const STORED: Record<string, number> = {
    ...Object.fromEntries(synthDescriptor.parameters.map((parameter) => [parameter.id, parameter.defaultValue])),
    attack: 0.01,
    decay: 0.2,
    sustain: 0.7,
    release: 0.3,
    filterCutoff: 3000,
    filterResonance: 1,
    filterEnvAmount: 0,
    detune: 0,
    gain: 0.3,
    osc2Mix: 0,
    subOscLevel: 0,
    noiseLevel: 0,
    vibratoRate: 0,
    vibratoDepth: 0,
    stereoSpread: 0,
    filterVelocitySensitivity: 0,
};

const CHANGES = [
    { id: 'a', beat: 0, tempo: 120, curve: 'instant' as const },
    { id: 'b', beat: 2, tempo: 60, curve: 'instant' as const },
];

function midiTrack(): Track {
    return {
        id: 'track-1',
        name: 'Synth',
        kind: 'midi',
        muted: false,
        soloed: false,
        disabled: false,
        gain: 0.8,
        pan: 0,
        parentId: null,
        outputId: 'master',
        vcaGroupId: null,
        sends: [],
        midiFx: [],
        followChordTrack: false,
        automationMode: 'read',
        freezeState: { status: 'unfrozen' },
        devices: [{ id: 'synth-1', name: 'Synth', type: 'builtin-synth', bypassed: false, parameterValues: STORED }],
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Clip',
                type: 'midi',
                muted: false,
                startBeat: 0,
                endBeat: 16,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                loopEnabled: false,
            } as Clip,
        ],
    } as unknown as Track;
}

function lane(parameterId: string, from: number, to: number) {
    const parameter = synthDescriptor.parameters.find((candidate) => candidate.id === parameterId)!;
    return {
        id: `lane-${parameterId}`,
        trackId: 'track-1',
        parameterId: `synth-1:${parameterId}`,
        parameterName: parameterId,
        points: [
            { beat: 0, value: from, curve: 'linear', tension: 0 },
            { beat: 8, value: to, curve: 'linear', tension: 0 },
        ],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: parameter.minValue,
        maxValue: parameter.maxValue,
    };
}

const NOTES = [
    { id: 'held', pitch: 69, startBeat: 0, duration: 4, velocity: 127 },
    { id: 'later', pitch: 57, startBeat: 3, duration: 1, velocity: 90 },
];

function secondsAt(beat: number): number {
    return projectPpqEndpoints({
        startPpq: beat,
        endPpq: beat,
        defaultTempo: 120,
        sampleRate: 48_000,
        changes: CHANGES,
    }).startSeconds;
}

async function playLive(): Promise<void> {
    // A fifth of a beat a window, past the longest release.
    for (let index = 0; index < 50; index++) {
        const fromBeat = index * 0.2;
        // Each window is scheduled a look-ahead before the audio reaches it.
        now = Math.max(0, secondsAt(fromBeat) - 0.1);
        await scheduleMidiNotes(
            fromBeat,
            (index + 1) * 0.2,
            beatAtSecondsFromAnchor(CHANGES, 0, now, 120),
            new Set<string>(),
            [],
            defaultTransportState,
            120
        );
    }
}

function followedSets(): string[][] {
    return vi.mocked(scheduleAutomatedNote).mock.calls.map(([input]) => Array.from(input.followedParams).toSorted());
}

/** Every AudioParam of the voices, as written. Times and values round at a millionth, far under one sample. */
function voiceCurves(rendered: ReturnType<typeof makeGraph>) {
    const params: Record<string, FakeParam> = {};
    for (const [index, filter] of rendered.filters.entries()) {
        params[`cutoff ${index}`] = filter.frequency;
        params[`resonance ${index}`] = filter.Q;
        params[`envelope ${index}`] = (filter.outputs[0] as FakeGain).gain;
    }
    for (const [index, oscillator] of rendered.oscillators.entries()) {
        params[`frequency ${index}`] = oscillator.frequency;
        params[`detune ${index}`] = oscillator.detune;
        params[`level ${index}`] = (oscillator.outputs[0] as FakeGain).gain;
    }
    for (const [index, panner] of rendered.panners.entries()) {
        params[`pan ${index}`] = panner.pan;
    }
    return Object.fromEntries(
        Object.entries(params).map(([name, param]) => [
            name,
            param.events.map((event) => ({
                method: event.method,
                time: Number(event.time.toFixed(6)),
                value: Number(event.value.toFixed(6)),
            })),
        ])
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    disposePlayheadScheduler();
    modulationStore.set({ modulators: [] });
    setModulationDependencies({
        updateDeviceParam: vi.fn(),
        getPluginParamRange: (_deviceType, parameterId) => {
            const parameter = synthDescriptor.parameters.find((candidate) => candidate.id === parameterId);
            if (!parameter) {
                return null;
            }
            return {
                min: parameter.minValue,
                max: parameter.maxValue,
                defaultValue: parameter.defaultValue,
                automatable: parameter.automatable,
            };
        },
        quantiseValue: ({ value }) => value,
    });
    vi.stubGlobal('AudioBuffer', FakeAudioBuffer);
    vi.stubGlobal('StereoPannerNode', FakeStereoPanner);
    vi.stubGlobal('OfflineAudioContext', FakeOfflineContext);
    (tempoMapStore as { value: unknown }).value = { changes: CHANGES };
    vi.mocked(getCurrentTime).mockImplementation(() => now);
    vi.mocked(getCompensationDelay).mockReturnValue(0);
    vi.mocked(getAudioContext).mockImplementation(
        () =>
            ({
                sampleRate: 48_000,
                get currentTime() {
                    return now;
                },
                ...graph.factories,
            }) as unknown as AudioContext
    );
    vi.mocked(ensureTrackStrip).mockImplementation(
        () => ({ gainNode: { connect: () => {} }, deviceNodes: [] }) as unknown as ReturnType<typeof ensureTrackStrip>
    );
    vi.mocked(isRecordingAutomation).mockReturnValue(false);
    vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        }))
    );
    vi.mocked(getSynthParamsForTrack).mockImplementation((trackId) =>
        getSynthParamsFromDevices(trackStore.value?.tracks.find((track) => track.id === trackId)?.devices ?? [])
    );
    (trackStore as { value: unknown }).value = { tracks: [midiTrack()] };
    (midiStore as { value: unknown }).value = {
        notesByClipId: { 'clip-1': NOTES },
        ccByClipId: {},
        pitchBendByClipId: {},
        probabilitySeed: 1,
    };
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('a built-in synth lane, live and in a render', () => {
    it.each([
        ['filterCutoff', 500, 4500],
        ['gain', 0.1, 0.9],
        ['attack', 0.05, 0.5],
        ['release', 0.2, 1.5],
        ['osc2Mix', 0.1, 0.9],
        ['stereoSpread', 0.1, 0.9],
    ])('writes the same curves for a lane on %s', async (parameterId, from, to) => {
        (automationStore as { value: unknown }).value = { lanes: [lane(parameterId, from, to)] };

        graph = makeGraph();
        now = 0;
        await playLive();
        const live = { curves: voiceCurves(graph), followed: followedSets(), panners: graph.panners.length };

        vi.mocked(scheduleAutomatedNote).mockClear();
        graph = makeGraph();
        now = 0;
        await renderTrackSubgraphOffline({
            targetTrackId: 'track-1',
            renderTracks: [midiTrack()],
            startBeat: 0,
            endBeat: 8,
            tailSeconds: 2,
        });
        const rendered = { curves: voiceCurves(graph), followed: followedSets(), panners: graph.panners.length };

        expect(live.followed).toEqual([[parameterId], [parameterId]]);
        expect(rendered.followed).toEqual(live.followed);
        expect(rendered.panners).toBe(live.panners);
        expect(rendered.curves).toEqual(live.curves);
    });
});

describe('a modulator on the built-in synth, live and in a render', () => {
    it.each([false, true])('adds an LFO to the %s automation-lane base', async (hasLane) => {
        const base = hasLane ? 1000 : 3000;
        (automationStore as { value: unknown }).value = {
            lanes: hasLane ? [lane('filterCutoff', base, base)] : [],
        };
        const lfo: NonNullable<Parameters<typeof buildOfflineModulatorPlans>[0]['modulators']>[number] = {
            id: 'lfo-1',
            name: 'Cutoff LFO',
            trackId: 'track-1',
            kind: 'lfo',
            config: { kind: 'lfo', waveform: 'square', rate: 2, sync: true, phase: 0, depth: 1 },
            mappings: [
                { targetTrackId: 'track-1', targetDeviceId: 'synth-1', targetParamId: 'filterCutoff', amount: 0.1 },
            ],
            enabled: true,
        };
        modulationStore.set({ modulators: [lfo] });
        const plans = buildOfflineModulatorPlans({ tracks: [midiTrack()] });
        expect(plans).toHaveLength(1);
        expect(plans[0]).toMatchObject({
            targetTrackId: 'track-1',
            deviceId: 'synth-1',
            parameterId: 'filterCutoff',
            paramMin: 20,
            paramMax: 20_000,
        });
        expect(plans[0]!.deltaAtBeat(0.5)).toBeCloseTo(1998, 8);
        expect(plans[0]!.deltaAtBeat(1.5)).toBe(0);

        async function observe(enabled: boolean, offline: boolean): Promise<number[]> {
            disposePlayheadScheduler();
            modulationStore.set({ modulators: [{ ...lfo, enabled }] });
            graph = makeGraph();
            now = 0;
            if (offline) {
                await renderTrackSubgraphOffline({
                    targetTrackId: 'track-1',
                    renderTracks: [midiTrack()],
                    startBeat: 0,
                    endBeat: 8,
                    tailSeconds: 2,
                });
            } else {
                await playLive();
            }
            const events = graph.filters[0]!.frequency.events;
            return [0.25, 0.75].map((time) => {
                const event = events.findLast((candidate) => candidate.time <= time);
                if (!event) {
                    throw new Error(`No cutoff value at ${time} seconds`);
                }
                return event.value;
            });
        }

        const liveControl = await observe(false, false);
        const liveModulated = await observe(true, false);
        const offlineControl = await observe(false, true);
        const offlineModulated = await observe(true, true);
        const expected = [base + 1998, base];
        const observed = { liveControl, liveModulated, offlineControl, offlineModulated };

        expect(liveControl).toEqual([base, base]);
        expect(offlineControl).toEqual([base, base]);
        expect.soft(liveModulated, JSON.stringify(observed)).toEqual(expected);
        expect.soft(offlineModulated, JSON.stringify(observed)).toEqual(expected);
    });
});
