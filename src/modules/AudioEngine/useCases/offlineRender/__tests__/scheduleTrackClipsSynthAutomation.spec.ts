import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureOfflineRenderProjections } from '#/app/configureOfflineRenderProjections';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Clip, type Track } from '#/modules/Arrangement/stores';
import { getAutomationDeviceDescriptor } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { createOfflineAutomationEvaluator } from '#/modules/Automation/useCases';
import { type MidiStoreState } from '#/modules/MIDI/stores';
import { createGrooveMidiEventProjector, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import { getSynthParamsFromDevices, scheduleAutomatedNote, scheduleNoteOffline } from '#/modules/Synth/useCases';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { scheduleTrackClips } from '../scheduleTrackClips';

configureOfflineRenderProjections();
registerDeviceEnginePorts();

// The lane rule, the lane evaluation, the parameter law and the built-in synth voice are the real ones. The
// doubles are the lane store and the Web Audio surface the voice writes into.
vi.mock('#/modules/Automation/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/stores')>()),
    automationStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Synth/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Synth/useCases')>();
    return {
        ...actual,
        scheduleNoteOffline: vi.fn(actual.scheduleNoteOffline),
        scheduleAutomatedNote: vi.fn(actual.scheduleAutomatedNote),
    };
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
    return {
        outputs,
        connect: (destination: unknown) => outputs.push(destination),
        // The render connector rewires its sum tree as it grows.
        disconnect: (destination?: unknown) => {
            const kept = destination === undefined ? [] : outputs.filter((output) => output !== destination);
            outputs.splice(0, outputs.length, ...kept);
        },
    };
}

function makeSource() {
    return { ...makeNode(), start: () => {}, stop: () => {}, onended: null as null | (() => void) };
}

type FakeNode = ReturnType<typeof makeNode>;
type FakeGain = FakeNode & { gain: FakeParam };

function makeGraph() {
    const gains: FakeGain[] = [];
    const filters: (FakeNode & { frequency: FakeParam; Q: FakeParam })[] = [];
    const oscillators: (FakeNode & { frequency: FakeParam; detune: FakeParam })[] = [];
    const bufferSources: FakeNode[] = [];
    const panners: (FakeNode & { pan: FakeParam })[] = [];
    const ctx = {
        sampleRate: 48_000,
        currentTime: 0,
        createGain: () => {
            const node = { ...makeNode(), gain: makeParam() };
            gains.push(node);
            return node;
        },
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
        createBufferSource: () => {
            const node = makeSource();
            bufferSources.push(node);
            return node;
        },
    } as unknown as OfflineAudioContext;
    return { ctx, gains, filters, oscillators, bufferSources, panners };
}

let graph = makeGraph();

class FakeStereoPanner {
    pan = makeParam();
    outputs: unknown[] = [];
    constructor() {
        graph.panners.push(this);
    }
    connect(destination: unknown) {
        return this.outputs.push(destination);
    }
    disconnect() {}
}

class FakeAudioBuffer {
    readonly sampleRate: number;
    private readonly channel: Float32Array;
    constructor(options: { length: number; sampleRate: number }) {
        this.sampleRate = options.sampleRate;
        this.channel = new Float32Array(options.length);
    }
    getChannelData(): Float32Array {
        return this.channel;
    }
}

const synthDescriptor = getAutomationDeviceDescriptor('builtin-synth')!;
const automatableParameters = synthDescriptor.parameters.filter((parameter) => parameter.automatable);

/** The stored settings: every optional layer off. */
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

/** Every optional layer on, so each parameter has an AudioParam to move. */
const LAYERED: Record<string, number> = {
    ...STORED,
    filterEnvAmount: 500,
    osc2Mix: 0.5,
    subOscLevel: 0.2,
    noiseLevel: 0.2,
    vibratoRate: 5,
    vibratoDepth: 10,
    stereoSpread: 0.3,
};

type Device = Track['devices'][number];

function synthDevice(overrides: Partial<Device> = {}): Device {
    return {
        id: 'synth-1',
        name: 'Synth',
        type: 'builtin-synth',
        bypassed: false,
        parameterValues: STORED,
        ...overrides,
    };
}

function midiClip(overrides: Partial<Clip> = {}): Clip {
    return {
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
        color: '#fff',
        locked: false,
        loopEnabled: false,
        ...overrides,
    };
}

function midiTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [midiClip()],
        devices: [synthDevice()],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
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

type Point = { beat: number; value: number; curve: 'linear' | 'step'; tension: number };

function points(curve: Point['curve'], ...pairs: [number, number][]): Point[] {
    return pairs.map(([beat, value]) => ({ beat, value, curve, tension: 0 }));
}

function lane(overrides: Record<string, unknown> = {}) {
    return {
        id: 'lane-1',
        trackId: 'track-1',
        parameterId: 'synth-1:filterCutoff',
        parameterName: 'Cutoff',
        // 500 at beat 0 rising 500 a beat: at 120 BPM from time 0, 500 + 1000 a second.
        points: points('linear', [0, 500], [8, 4500]),
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 20,
        maxValue: 20_000,
        ...overrides,
    };
}

type Lane = ReturnType<typeof lane>;

/** A lane on stereo spread, which also changes the voice's wiring when it drives a note. */
function spreadLane(overrides: Record<string, unknown> = {}): Lane {
    return lane({
        parameterId: 'synth-1:stereoSpread',
        points: points('linear', [0, 0.2], [8, 0.8]),
        minValue: 0,
        maxValue: 1,
        ...overrides,
    });
}

type Note = { id: string; pitch: number; startBeat: number; duration: number; velocity: number };

function note(id: string, startBeat: number, duration: number): Note {
    return { id, pitch: 69, startBeat, duration, velocity: 127 };
}

type Changes = Parameters<typeof scheduleTrackClips>[0]['changes'];

type RunInput = {
    track?: Track;
    lanes?: Lane[];
    notes?: Note[];
    changes?: Changes;
    defaultTempo?: number;
    regionStartBeat?: number;
    regionEndSeconds?: number;
    includeAutomation?: boolean;
    compensationMs?: number;
    scheduleFrame?: Parameters<typeof scheduleTrackClips>[0]['scheduleFrame'];
    withoutBeatProjection?: boolean;
};

async function render({
    track = midiTrack(),
    lanes = [lane()],
    notes = [note('held', 0, 8)],
    changes = [],
    defaultTempo = 120,
    regionStartBeat,
    regionEndSeconds,
    includeAutomation,
    compensationMs = 0,
    scheduleFrame,
    withoutBeatProjection = false,
}: RunInput = {}) {
    graph = makeGraph();
    vi.mocked(scheduleNoteOffline).mockClear();
    vi.mocked(scheduleAutomatedNote).mockClear();
    (automationStore as { value: unknown }).value = { lanes };
    const midi: NonNullable<MidiStoreState> = {
        notesByClipId: { 'clip-1': notes },
        ccByClipId: {},
        pitchBendByClipId: {},
        probabilitySeed: 1,
    };
    const latencyTrack = midiTrack({
        id: 'track-latent',
        clips: [],
        devices: [synthDevice({ id: 'latent-1', type: 'latent' })],
    });
    await scheduleTrackClips({
        offlineCtx: graph.ctx,
        track,
        midi,
        trackInputNode: makeNode() as unknown as GainNode,
        trackGainNode: makeNode() as unknown as GainNode,
        trackPanNode: makeNode() as unknown as StereoPannerNode,
        destination: makeNode() as unknown as AudioNode,
        durationSeconds: 60,
        defaultTempo,
        changes,
        regionStartBeat,
        regionEndSeconds,
        includeAutomation,
        scheduleFrame,
        pendingWorkletEvents: [],
        allTracks: [track],
        deviceEntriesByTrack: new Map([[track.id, []]]),
        latency: {
            tracks: [track, latencyTrack],
            routes: [],
            deviceLatencyMs: new Map([['latent-1', compensationMs]]),
        },
        projections: {
            projectMidiEvents: createGrooveMidiEventProjector(),
            projectPpqEndpoints,
            beatAtSecondsFromAnchor: withoutBeatProjection ? undefined : beatAtSecondsFromAnchor,
            processYeastMidi: undefined,
            resolveTempoAtBeat,
            selectMidiEventProbability: shouldPlayMidiEvent,
            projectChordPitch: ({ pitch }) => pitch,
            evaluateAutomationValue: createOfflineAutomationEvaluator(lanes),
        },
    });
    return graph;
}

type Graph = ReturnType<typeof makeGraph>;

function cutoffOf(rendered: Graph = graph, voice = 0): FakeParam {
    return rendered.filters[voice]!.frequency;
}

function envelopeOf(rendered: Graph = graph, voice = 0): FakeParam {
    return (rendered.filters[voice]!.outputs[0] as FakeGain).gain;
}

function gainAfter(source: FakeNode): FakeParam {
    return (source.outputs[0] as FakeGain).gain;
}

function lastEvent(param: FakeParam): ParamEvent {
    return param.events.at(-1)!;
}

function followedSets(): string[][] {
    return vi.mocked(scheduleAutomatedNote).mock.calls.map(([input]) => Array.from(input.followedParams));
}

/** The plain call's arguments without the context, the leaf and the connector, which differ by render. */
function plainCalls(): unknown[][] {
    return vi
        .mocked(scheduleNoteOffline)
        .mock.calls.map((call) => [call[2], call[3], call[4], call[5], call[6], call[8]]);
}

/** The AudioParam each automatable setting moves, on a voice with every layer. Oscillators: osc1, osc2, sub, LFO. */
const TARGETS: Record<string, (rendered: Graph) => FakeParam> = {
    attack: (rendered) => envelopeOf(rendered),
    decay: (rendered) => envelopeOf(rendered),
    sustain: (rendered) => envelopeOf(rendered),
    release: (rendered) => envelopeOf(rendered),
    gain: (rendered) => envelopeOf(rendered),
    filterCutoff: (rendered) => cutoffOf(rendered),
    filterEnvAmount: (rendered) => cutoffOf(rendered),
    filterResonance: (rendered) => rendered.filters[0]!.Q,
    detune: (rendered) => rendered.oscillators[0]!.detune,
    osc2Detune: (rendered) => rendered.oscillators[1]!.detune,
    osc2Mix: (rendered) => gainAfter(rendered.oscillators[1]!),
    subOscLevel: (rendered) => gainAfter(rendered.oscillators[2]!),
    noiseLevel: (rendered) => gainAfter(rendered.bufferSources[0]!),
    vibratoRate: (rendered) => rendered.oscillators[3]!.frequency,
    vibratoDepth: (rendered) => gainAfter(rendered.oscillators[3]!),
    stereoSpread: (rendered) => rendered.panners[1]!.pan,
};

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('AudioBuffer', FakeAudioBuffer);
    vi.stubGlobal('StereoPannerNode', FakeStereoPanner);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('scheduleTrackClips with automation on the built-in synth', () => {
    it('sweeps the cutoff of a held note to the end of its release', async () => {
        await render({ lanes: [lane({ points: points('linear', [0, 500], [16, 8500]) })] });

        expect(followedSets()).toEqual([['filterCutoff']]);
        expect(scheduleNoteOffline).not.toHaveBeenCalled();
        const written = cutoffOf().events;
        expect(written[0]).toMatchObject({ method: 'setValueAtTime', time: 0 });
        // The note ends at 4 s and its release at 4.3 s.
        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(4.29);
        for (const event of written) {
            expect(event.value, `cutoff at ${event.time} s`).toBeCloseTo(500 + 1000 * event.time, 0);
        }
    });

    it('reads the lane at each of several notes', async () => {
        await render({ notes: [note('first', 0, 1), note('second', 4, 1)] });

        expect(cutoffOf(graph, 0).events[0]!.value).toBeCloseTo(500, 1);
        expect(cutoffOf(graph, 1).events[0]!.value).toBeCloseTo(2500, 1);
    });

    it.each(automatableParameters.map((parameter) => [parameter.id, parameter] as const))(
        'moves the AudioParam of %s',
        async (parameterId, parameter) => {
            const track = midiTrack({ devices: [synthDevice({ parameterValues: LAYERED })] });
            const range = parameter.maxValue - parameter.minValue;
            const laneOf = (from: number, to: number) =>
                lane({
                    parameterId: `synth-1:${parameterId}`,
                    points: points('linear', [0, from], [8, to]),
                    minValue: parameter.minValue,
                    maxValue: parameter.maxValue,
                });
            const notes = [note('held', 0, 4)];
            const stored = LAYERED[parameterId]!;
            const flat = await render({ track, notes, lanes: [laneOf(stored, stored)] });
            const moved = await render({
                track,
                notes,
                lanes: [laneOf(parameter.minValue + 0.6 * range, parameter.minValue + 0.9 * range)],
            });

            expect(followedSets()).toEqual([[parameterId]]);
            expect(TARGETS[parameterId]!(moved).events).not.toEqual(TARGETS[parameterId]!(flat).events);
        }
    );

    it.each<[string, () => RunInput]>([
        ['there is no lane', () => ({ lanes: [] })],
        ['the lane holds no point', () => ({ lanes: [spreadLane({ points: [] })] })],
        ['the lane is disabled', () => ({ lanes: [spreadLane({ enabled: false })] })],
        ['the track automation mode is off', () => ({ track: midiTrack({ automationMode: 'off' }) })],
        ['the render leaves automation out', () => ({ includeAutomation: false })],
        [
            // A bypassed synth with nothing after it is silent. A Fermenter the render built no node for
            // falls back to the built-in voice, which reads the first synth on the track, bypassed or not.
            'the synth is bypassed',
            () => ({
                track: midiTrack({
                    devices: [
                        synthDevice({ bypassed: true }),
                        synthDevice({ id: 'ferm-1', type: 'fermenter', parameterValues: {} }),
                    ],
                }),
            }),
        ],
        [
            'the clip lane does not overlap the note',
            () => ({
                track: midiTrack({ clips: [midiClip(), midiClip({ id: 'window', startBeat: 8, endBeat: 12 })] }),
                lanes: [spreadLane({ clipId: 'window' })],
            }),
        ],
        [
            'the device holds no value for the setting',
            () => ({
                track: midiTrack({
                    devices: [
                        synthDevice({
                            parameterValues: Object.fromEntries(
                                Object.entries(STORED).filter(([id]) => id !== 'stereoSpread')
                            ),
                        }),
                    ],
                }),
            }),
        ],
    ])('makes the plain voice call when %s', async (_name, scenario) => {
        const input: RunInput = { lanes: [spreadLane()], notes: [note('held', 0, 4)], ...scenario() };
        await render({ ...input, lanes: [] });
        const expected = plainCalls();
        expect(expected).toHaveLength(1);

        await render(input);

        expect(scheduleAutomatedNote).not.toHaveBeenCalled();
        expect(plainCalls()).toEqual(expected);
        expect(graph.panners).toHaveLength(0);
    });

    it('passes the stored settings, timing and clip gain to the plain voice call', async () => {
        const track = midiTrack();

        await render({ track, lanes: [], notes: [note('held', 1, 2)] });

        expect(scheduleNoteOffline).toHaveBeenCalledExactlyOnceWith(
            graph.ctx,
            expect.anything(),
            69,
            0.5,
            1,
            127,
            getSynthParamsFromDevices(track.devices),
            undefined,
            1,
            expect.any(Function)
        );
    });

    it('holds a lane value outside the setting to its range', async () => {
        await render({ lanes: [lane({ points: points('linear', [0, 90_000], [8, 90_000]) })] });

        expect(cutoffOf().events[0]!.value).toBe(20_000);
    });

    it('reads the lane from where a region starts inside it and inside a note', async () => {
        await render({ regionStartBeat: 4 });

        expect(cutoffOf().events[0]).toMatchObject({ time: 0 });
        expect(cutoffOf().events[0]!.value).toBeCloseTo(2500, 0);
        const atHalfASecond = cutoffOf().events.find((event) => Math.abs(event.time - 0.5) < 1e-6);
        expect(atHalfASecond?.value).toBeCloseTo(3000, 0);
    });

    it('releases a note the region end cuts, still following the lane', async () => {
        await render({ regionEndSeconds: 1 });

        expect(lastEvent(envelopeOf())).toMatchObject({ value: 0, time: expect.closeTo(1.3, 6) });
        expect(lastEvent(cutoffOf()).time).toBeGreaterThan(1.29);
        expect(lastEvent(cutoffOf()).value).toBeCloseTo(500 + 1000 * lastEvent(cutoffOf()).time, 0);
    });

    it('delays the lane with the note by the latency compensation', async () => {
        await render({ compensationMs: 50 });

        expect(cutoffOf().events[0]!.time).toBeCloseTo(0.05, 6);
        expect(cutoffOf().events[0]!.value).toBeCloseTo(500, 1);
        const oneSecondIn = cutoffOf().events.find((event) => Math.abs(event.time - 1.05) < 1e-6);
        expect(oneSecondIn?.value).toBeCloseTo(1500, 0);
    });

    it.each<[string, Changes]>([
        [
            'a tempo change',
            [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 1, tempo: 60, curve: 'instant' },
            ],
        ],
        [
            'a tempo ramp',
            [
                { id: 'a', beat: 0, tempo: 120, curve: 'linear' },
                { id: 'b', beat: 4, tempo: 60, curve: 'instant' },
            ],
        ],
    ])('reads beats through %s', async (_name, changes) => {
        await render({ changes, notes: [note('held', 0, 4)] });

        expect(cutoffOf().events.length).toBeGreaterThan(100);
        for (const event of cutoffOf().events) {
            const beat = beatAtSecondsFromAnchor(changes, 0, event.time, 120);
            expect(event.value, `cutoff at ${event.time} s`).toBeCloseTo(500 + 500 * beat, 0);
        }
    });

    it("reads a step on the note's own beat at a note start the sample grid rounds down", async () => {
        // At 140 BPM and 48 kHz beat 1 is sample 20571.43.
        await render({
            defaultTempo: 140,
            notes: [note('on-step', 1, 1)],
            lanes: [lane({ points: points('step', [0, 500], [1, 4500]) })],
        });

        expect(cutoffOf().events[0]!.value).toBe(4500);
    });

    it('reads a step on the note beat in a region whose start the sample grid rounds up', async () => {
        // Beat 6 is sample 123428.57 and beat 8 is 164571.43: the two roundings add up to most of a sample.
        await render({
            defaultTempo: 140,
            regionStartBeat: 6,
            notes: [note('on-step', 8, 1)],
            lanes: [lane({ points: points('step', [0, 500], [8, 4500]) })],
        });

        expect(cutoffOf().events[0]!.value).toBe(4500);
    });

    it("keeps a clip lane's last cutoff through the release of a note ending on the clip's last beat", async () => {
        await render({
            track: midiTrack({ clips: [midiClip(), midiClip({ id: 'window', startBeat: 0, endBeat: 0.4 })] }),
            notes: [note('short', 0, 0.4)],
            lanes: [lane({ clipId: 'window' })],
        });

        expect(lastEvent(envelopeOf()).time).toBeCloseTo(0.5, 6);
        const released = cutoffOf().events.filter((event) => event.time >= 0.2 - 1e-9);
        expect(released.length).toBeGreaterThan(0);
        for (const event of released) {
            expect(event.value, `cutoff at ${event.time} s`).toBeCloseTo(700, 1);
        }
    });

    it('writes the same voice when it is built during the render', async () => {
        const track = midiTrack({ devices: [synthDevice({ parameterValues: LAYERED })] });
        const notes = [note('late', 8, 2)];
        const immediate = await render({ track, notes });
        const deferred: (() => void)[] = [];

        const later = await render({
            track,
            notes,
            scheduleFrame: (_time, call) => {
                deferred.push(call);
            },
        });
        expect(later.filters).toHaveLength(0);
        for (const call of deferred) {
            call();
        }

        expect(later.filters).toHaveLength(1);
        expect(cutoffOf(later).events).toEqual(cutoffOf(immediate).events);
        expect(envelopeOf(later).events).toEqual(envelopeOf(immediate).events);
    });

    it('sums every layer of a followed voice through the render connector', async () => {
        await render({ track: midiTrack({ devices: [synthDevice({ parameterValues: LAYERED })] }) });

        const nodes: FakeNode[] = [...graph.gains, ...graph.panners, ...graph.oscillators, ...graph.bufferSources];
        const mixer = graph.gains.find((node) => node.outputs.includes(graph.filters[0]))!;
        expect(followedSets()).toEqual([['filterCutoff']]);
        expect(nodes.filter((node) => node.outputs.includes(mixer))).toHaveLength(1);
    });

    it('refuses to render a followed note without a way to read beats', async () => {
        await expect(render({ withoutBeatProjection: true })).rejects.toThrow(/automation/i);
    });
});
