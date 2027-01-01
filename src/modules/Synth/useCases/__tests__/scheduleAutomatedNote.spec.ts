import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type BuiltinSynthAutomatableParam, type BuiltinSynthParams } from '../../models/BuiltinSynthTypes';
import { scheduleAutomatedNote } from '../scheduleAutomatedNote';
import { scheduleNote } from '../scheduleNote';

type ParamEvent = { method: string; value: number; time: number };

function makeParam() {
    const events: ParamEvent[] = [];
    const cancels: number[] = [];
    const targets: { value: number; time: number; constant: number }[] = [];
    let currentValue = 0;
    return {
        events,
        cancels,
        targets,
        setTargetAtTime: (value: number, time: number, constant: number) => targets.push({ value, time, constant }),
        // As Web Audio does: every event at or after the time goes.
        cancelScheduledValues: (time: number) => {
            cancels.push(time);
            const kept = events.filter((event) => event.time < time);
            events.splice(0, events.length, ...kept);
        },
        get value() {
            return currentValue;
        },
        set value(value: number) {
            currentValue = value;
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
        disconnect: () => {},
    };
}

function makeSource() {
    const stops: number[] = [];
    return {
        ...makeNode(),
        stops,
        start: () => {},
        stop: (time: number) => stops.push(time),
        onended: null as null | (() => void),
    };
}

function makeFakeContext() {
    const oscillators: ReturnType<typeof makeOscillator>[] = [];
    const gains: ReturnType<typeof makeGain>[] = [];
    const filters: ReturnType<typeof makeFilter>[] = [];
    const bufferSources: ReturnType<typeof makeSource>[] = [];
    const panners: { outputs: unknown[]; pan: FakeParam }[] = [];
    const constants: { outputs: unknown[]; offset: FakeParam; starts: number[]; stops: number; disconnects: number }[] =
        [];

    function makeGain() {
        return { ...makeNode(), gain: makeParam() };
    }
    function makeOscillator() {
        return Object.assign(makeSource(), { type: 'sawtooth', frequency: makeParam(), detune: makeParam() });
    }
    function makeFilter() {
        return { ...makeNode(), type: 'lowpass', frequency: makeParam(), Q: makeParam() };
    }

    const clock = { now: 0 };
    const ctx = {
        get currentTime() {
            return clock.now;
        },
        sampleRate: 48000,
        createConstantSource: () => {
            const node = {
                ...makeNode(),
                offset: makeParam(),
                starts: [] as number[],
                stops: 0,
                disconnects: 0,
                start(time: number) {
                    this.starts.push(time);
                },
                stop() {
                    this.stops++;
                },
                disconnect() {
                    this.disconnects++;
                },
            };
            constants.push(node);
            return node;
        },
        createGain: () => {
            const node = makeGain();
            gains.push(node);
            return node;
        },
        createOscillator: () => {
            const node = makeOscillator();
            oscillators.push(node);
            return node;
        },
        createBiquadFilter: () => {
            const node = makeFilter();
            filters.push(node);
            return node;
        },
        createBufferSource: () => {
            const node = makeSource();
            bufferSources.push(node);
            return node;
        },
    } as unknown as BaseAudioContext;

    class FakeStereoPanner {
        outputs: unknown[] = [];
        pan = makeParam();
        constructor(_context?: unknown, options?: { pan: number }) {
            if (options) {
                this.pan.value = options.pan;
            }
            panners.push(this);
        }
        connect(destination: unknown) {
            this.outputs.push(destination);
        }
        disconnect() {}
    }
    vi.stubGlobal('StereoPannerNode', FakeStereoPanner);

    return { ctx, clock, oscillators, gains, filters, bufferSources, panners, constants };
}

type Graph = ReturnType<typeof makeFakeContext>;

/** The voice's AudioParams, found by the node each one belongs to. */
function filterOf(graph: Graph) {
    return graph.filters[0]!;
}
function envelopeOf(graph: Graph): FakeParam {
    return (filterOf(graph).outputs[0] as { gain: FakeParam }).gain;
}
function levelAfter(source: { outputs: unknown[] } | undefined): FakeParam {
    return (source!.outputs[0] as { gain: FakeParam }).gain;
}
function subOscillatorOf(graph: Graph) {
    return graph.oscillators.find((oscillator) => oscillator.frequency.events[0]?.value === 220)!;
}
function lfoOf(graph: Graph) {
    return graph.oscillators.find((oscillator) => {
        const target = oscillator.outputs[0] as { outputs?: unknown[] } | undefined;
        return target?.outputs?.includes(graph.oscillators[0]!.detune) === true;
    })!;
}

function allParams(graph: Graph): FakeParam[] {
    return [
        ...graph.oscillators.flatMap((oscillator) => [oscillator.frequency, oscillator.detune]),
        ...graph.gains.map((node) => node.gain),
        ...graph.filters.flatMap((filter) => [filter.frequency, filter.Q]),
        ...graph.panners.map((panner) => panner.pan),
    ];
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

beforeEach(() => {
    vi.stubGlobal('AudioBuffer', FakeAudioBuffer);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

const destination = { connect: () => {}, disconnect: () => {} } as unknown as AudioNode;

const baseParams: BuiltinSynthParams = {
    waveform: 'sawtooth',
    attack: 0.02,
    decay: 0.02,
    sustain: 0.5,
    release: 0.1,
    filterCutoff: 1000,
    filterResonance: 1,
    filterType: 'lowpass',
    filterEnvAmount: 0,
    detune: 0,
    gain: 0.4,
    osc2Waveform: 'square',
    osc2Detune: 0,
    osc2Mix: 0,
    subOscLevel: 0,
    noiseLevel: 0,
    vibratoRate: 0,
    vibratoDepth: 0,
    vibratoDelay: 0.01,
    stereoSpread: 0,
    filterVelocitySensitivity: 0,
};

type ValueAt = (param: BuiltinSynthAutomatableParam, time: number) => number;

type VoiceOptions = {
    followed: readonly BuiltinSynthAutomatableParam[];
    params?: Partial<BuiltinSynthParams>;
    duration?: number;
    mpe?: Parameters<typeof scheduleAutomatedNote>[0]['mpe'];
};

function playAutomated({ followed, params, duration = 0.4, mpe }: VoiceOptions) {
    const graph = makeFakeContext();
    const voice = scheduleAutomatedNote({
        ctx: graph.ctx,
        destination,
        pitch: 69,
        startTime: 0,
        duration,
        velocity: 127,
        params: { ...baseParams, ...params },
        mpe,
        followedParams: new Set(followed),
    });
    return { graph, ...voice };
}

function playStatic(params: Partial<BuiltinSynthParams> = {}, duration = 0.4) {
    const graph = makeFakeContext();
    scheduleNote(graph.ctx, destination, 69, 0, duration, 127, { ...baseParams, ...params });
    return graph;
}

function renderAll(advance: (slice: { valueAt: ValueAt; untilTime: number }) => boolean, valueAt: ValueAt) {
    return advance({ valueAt, untilTime: Number.POSITIVE_INFINITY });
}

/** What the scheduled events make the parameter read at `time`, linear ramps included. */
function levelAt(param: FakeParam, time: number): number {
    let previous = { value: 0, time: 0 };
    for (const event of param.events) {
        if (event.time >= time - 1e-9) {
            if (Math.abs(event.time - time) <= 1e-9) {
                previous = event;
                continue;
            }
            if (event.method !== 'linearRampToValueAtTime') {
                return previous.value;
            }
            const progress = (time - previous.time) / (event.time - previous.time);
            return previous.value + (event.value - previous.value) * progress;
        }
        previous = event;
    }
    return previous.value;
}

function writesBetween(param: FakeParam, from: number, to: number) {
    return param.events.filter((event) => event.time > from && event.time < to);
}

type ContinuousCase = {
    param: BuiltinSynthAutomatableParam;
    from: number;
    to: number;
    stepAt: number;
    params?: Partial<BuiltinSynthParams>;
    targets: { read: (graph: Graph) => FakeParam; before: number; after: number }[];
};

const noiseAt = (level: number, time: number) => level * 0.5 * (0.001 / (level * 0.5)) ** (time / 0.05);

const continuousCases: ContinuousCase[] = [
    {
        param: 'filterCutoff',
        from: 1000,
        to: 4000,
        stepAt: 0.2,
        targets: [{ read: (graph) => filterOf(graph).frequency, before: 1000, after: 4000 }],
    },
    {
        param: 'filterResonance',
        from: 1,
        to: 8,
        stepAt: 0.2,
        targets: [{ read: (graph) => filterOf(graph).Q, before: 1, after: 8 }],
    },
    {
        param: 'filterEnvAmount',
        from: 100,
        to: 500,
        stepAt: 0.2,
        params: { attack: 0.6 },
        targets: [{ read: (graph) => filterOf(graph).frequency, before: 1100, after: 1500 }],
    },
    {
        param: 'gain',
        from: 0.4,
        to: 0.8,
        stepAt: 0.2,
        targets: [{ read: envelopeOf, before: 0.2, after: 0.4 }],
    },
    {
        param: 'detune',
        from: 3,
        to: 50,
        stepAt: 0.2,
        targets: [{ read: (graph) => graph.oscillators[0]!.detune, before: 3, after: 50 }],
    },
    {
        param: 'osc2Detune',
        from: 5,
        to: 20,
        stepAt: 0.2,
        params: { osc2Mix: 0.5, detune: 3 },
        targets: [{ read: (graph) => graph.oscillators[1]!.detune, before: 8, after: 23 }],
    },
    {
        param: 'osc2Mix',
        from: 0.25,
        to: 0.75,
        stepAt: 0.2,
        targets: [
            { read: (graph) => levelAfter(graph.oscillators[0]), before: 0.75, after: 0.25 },
            { read: (graph) => levelAfter(graph.oscillators[1]), before: 0.25, after: 0.75 },
        ],
    },
    {
        param: 'subOscLevel',
        from: 0.2,
        to: 0.6,
        stepAt: 0.2,
        targets: [{ read: (graph) => levelAfter(subOscillatorOf(graph)), before: 0.2, after: 0.6 }],
    },
    {
        param: 'noiseLevel',
        from: 0.2,
        to: 0.8,
        stepAt: 0.02,
        targets: [
            {
                read: (graph) => levelAfter(graph.bufferSources[0]),
                before: noiseAt(0.2, 0.015),
                after: noiseAt(0.8, 0.02),
            },
        ],
    },
    {
        param: 'vibratoRate',
        from: 4,
        to: 7,
        stepAt: 0.2,
        params: { vibratoDepth: 10 },
        targets: [{ read: (graph) => lfoOf(graph).frequency, before: 4, after: 7 }],
    },
    {
        param: 'vibratoDepth',
        from: 10,
        to: 30,
        stepAt: 0.2,
        params: { vibratoRate: 5 },
        targets: [{ read: (graph) => levelAfter(lfoOf(graph)), before: 10, after: 30 }],
    },
    {
        param: 'stereoSpread',
        from: 0.2,
        to: 0.8,
        stepAt: 0.2,
        params: { osc2Mix: 0.5 },
        targets: [
            { read: (graph) => graph.panners[0]!.pan, before: -0.2, after: -0.8 },
            { read: (graph) => graph.panners[1]!.pan, before: 0.2, after: 0.8 },
        ],
    },
];

describe('monitored pitch offset', () => {
    it('keeps the offset independent of the intrinsic detune and sibling voices', () => {
        const graph = makeFakeContext();
        const makeVoice = (initialCents: number) =>
            scheduleAutomatedNote({
                ctx: graph.ctx,
                destination,
                pitch: 69,
                startTime: 0.1,
                duration: 1,
                velocity: 127,
                params: { ...baseParams, osc2Mix: 0.5, subOscLevel: 0.2 },
                followedParams: new Set(['detune']),
                monitoredPitchBend: { initialCents },
            });
        const first = makeVoice(120);
        const sibling = makeVoice(0);
        expect(graph.constants).toHaveLength(1);
        const offset = graph.constants[0]!;
        expect(offset.outputs).toEqual([graph.oscillators[0]!.detune]);
        expect(offset.offset.events).toEqual([{ method: 'setValueAtTime', value: 120, time: 0.1 }]);
        expect(offset.starts).toEqual([0.1]);
        first.advance({ valueAt: (_param, time) => 10 + time * 10, untilTime: 0.3 });
        first.setPitchBend(-30, 0.2);
        first.advance({ valueAt: (_param, time) => 10 + time * 10, untilTime: 0.4 });
        first.setPitchBend(0, 0.35);
        expect(offset.offset.targets).toEqual([
            { value: -30, time: 0.2, constant: 0.003 },
            { value: 0, time: 0.35, constant: 0.003 },
        ]);
        expect(graph.oscillators[0]!.detune.events.length).toBeGreaterThan(1);
        expect(offset.outputs).not.toContain(graph.oscillators[1]!.detune);
        expect(offset.outputs).not.toContain(graph.oscillators[2]!.detune);
        sibling.setPitchBend(0, 0.4);
        expect(graph.constants).toHaveLength(1);
        sibling.setPitchBend(50, 0.5);
        const second = graph.constants[1]!;
        expect(second.outputs).toEqual([graph.oscillators[3]!.detune]);
        expect(second.offset.targets).toEqual([{ value: 50, time: 0.5, constant: 0.003 }]);
        first.retireAutomation(0.6);
        first.setPitchBend(40, 0.7);
        expect(offset.offset.targets).toHaveLength(2);
        expect(offset.stops).toBe(0);
        graph.oscillators[0]!.onended!();
        first.setPitchBend(20, 0.8);
        expect(offset.stops).toBe(1);
        expect(offset.disconnects).toBe(1);
        expect(second.stops).toBe(0);
    });

    it('does not allocate an offset for ordinary or untouched monitored voices', () => {
        const graph = makeFakeContext();
        const input = {
            ctx: graph.ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 127,
            params: baseParams,
            followedParams: new Set(['detune']),
        };
        scheduleAutomatedNote(input);
        const monitored = scheduleAutomatedNote({ ...input, monitoredPitchBend: { initialCents: 0 } });
        monitored.setPitchBend(0, 0.1);
        graph.oscillators[1]!.onended!();
        monitored.setPitchBend(50, 0.2);
        expect(graph.constants).toHaveLength(0);
    });
});

describe('scheduleAutomatedNote retirement', () => {
    it('cancels the provisional ending even after advancement has naturally ended', () => {
        const { graph, advance, retireAutomation } = playAutomated({ followed: ['gain'] });
        advance({ valueAt: () => 0.4, untilTime: 0.1 });
        graph.clock.now = 0.45;
        expect(advance({ valueAt: () => 0.4, untilTime: 0.5 })).toBe(true);
        const envelope = envelopeOf(graph);
        expect(retireAutomation(0.45)).toBe(true);
        expect(envelope.cancels.at(-1)).toBe(0.45);
    });

    it('reports false before an envelope is written and for a stale callback', () => {
        const { graph, retireAutomation } = playAutomated({ followed: ['gain'] });
        const envelope = envelopeOf(graph);
        const events = [...envelope.events];
        expect(retireAutomation(0.1)).toBe(false);
        expect(retireAutomation(0.2)).toBe(false);
        expect(envelope.events).toEqual(events);
        expect(envelope.cancels).toEqual([]);
    });

    it('returns false after the source has ended', () => {
        const { graph, advance, retireAutomation } = playAutomated({ followed: ['gain'] });
        advance({ valueAt: () => 0.4, untilTime: 0.1 });
        const envelope = envelopeOf(graph);
        const events = [...envelope.events];
        graph.oscillators[0]!.onended!();
        expect(retireAutomation(0.2)).toBe(false);
        expect(envelope.events).toEqual(events);
        expect(envelope.cancels).toEqual([]);
    });

    it('retires a written filter without claiming the untouched amplitude envelope', () => {
        const { graph, advance, retireAutomation } = playAutomated({ followed: ['filterCutoff'] });
        advance({ valueAt: () => 1000, untilTime: 0.1 });
        const filter = filterOf(graph).frequency;
        const envelope = envelopeOf(graph);
        const events = [...envelope.events];
        graph.clock.now = 0.05;
        expect(retireAutomation(0.08)).toBe(false);
        expect(filter.cancels.at(-1)).toBe(0.05);
        expect(filter.events.at(-1)?.time).toBe(0.08);
        expect(envelope.events).toEqual(events);
        expect(envelope.cancels).toEqual([]);
    });

    it.each(['hold', 'fallback'] as const)('retires one voice with %s without affecting its sibling', (mode) => {
        const graph = makeFakeContext();
        const makeVoice = () =>
            scheduleAutomatedNote({
                ctx: graph.ctx,
                destination,
                pitch: 69,
                startTime: 0,
                duration: 0.4,
                velocity: 127,
                params: baseParams,
                followedParams: new Set(['filterCutoff', 'gain']),
            });
        const first = makeVoice();
        const sibling = makeVoice();
        const valueAt: ValueAt = (param, time) => (param === 'gain' ? 0.4 + time : 1000 + 1000 * time);
        first.advance({ valueAt, untilTime: 0.2 });
        sibling.advance({ valueAt, untilTime: 0.2 });
        const filter = graph.filters[0]!.frequency;
        const envelope = (graph.filters[0]!.outputs[0] as { gain: FakeParam }).gain;
        const siblingFilter = graph.filters[1]!.frequency;
        const stops = [...graph.oscillators[0]!.stops];
        const held = [filter, envelope].map((param) => levelAt(param, 0.1));
        const holds: number[] = [];
        if (mode === 'hold') {
            for (const param of [filter, envelope]) {
                Object.assign(param, {
                    cancelAndHoldAtTime: (time: number) => {
                        const value = levelAt(param, time);
                        param.cancelScheduledValues(time);
                        param.setValueAtTime(value, time);
                        holds.push(time);
                    },
                });
            }
        } else {
            filter.value = 1111;
            envelope.value = 0.33;
        }
        graph.clock.now = 0.1;
        expect(first.retireAutomation(0.05)).toBe(true);
        expect(graph.oscillators[0]!.stops).toEqual(stops);
        expect(filter.cancels.at(-1)).toBe(0.1);
        expect(envelope.cancels.at(-1)).toBe(0.1);
        expect(filter.events.at(-1)?.value).toBeCloseTo(mode === 'hold' ? held[0]! : 1111);
        expect(envelope.events.at(-1)?.value).toBeCloseTo(mode === 'hold' ? held[1]! : 0.33);
        expect(holds).toEqual({ hold: [0.1, 0.1], fallback: [] }[mode]);
        const firstEvents = [...filter.events];
        const envelopeEvents = [...envelope.events];
        expect(first.retireAutomation(0.2)).toBe(false);
        expect(first.advance({ valueAt, untilTime: 0.3 })).toBe(true);
        expect(filter.events).toEqual(firstEvents);
        expect(envelope.events).toEqual(envelopeEvents);
        const siblingCount = siblingFilter.events.length;
        sibling.advance({ valueAt, untilTime: 0.3 });
        expect(siblingFilter.events.length).toBeGreaterThan(siblingCount);
        expect(siblingFilter.cancels).toEqual([]);
    });
});

describe('scheduleAutomatedNote continuous parameters', () => {
    it.each(continuousCases)(
        '$param moves its AudioParam on a held note within one 5 ms step',
        ({ param, from, to, stepAt, params, targets }) => {
            const { graph, advance } = playAutomated({ followed: [param], params });

            renderAll(advance, (_param, time) => (time < stepAt - 1e-6 ? from : to));

            for (const { read, before, after } of targets) {
                expect(writesBetween(read(graph), stepAt - 0.006, stepAt + 0.001)).toEqual([
                    expect.objectContaining({
                        value: expect.closeTo(before, 9),
                        time: expect.closeTo(stepAt - 0.005, 9),
                    }),
                    {
                        method: 'linearRampToValueAtTime',
                        value: expect.closeTo(after, 9),
                        time: expect.closeTo(stepAt, 9),
                    },
                ]);
            }
        }
    );

    it('traces a cutoff sweep for as long as the note is held', () => {
        const { graph, advance } = playAutomated({ followed: ['filterCutoff'], duration: 1 });

        renderAll(advance, (_param, time) => 1000 + 2000 * time);

        const events = filterOf(graph).frequency.events;
        expect(events[0]).toEqual({ method: 'setValueAtTime', value: 1000, time: 0 });
        expect(events.at(-1)!.time).toBeCloseTo(1.1, 9);
        for (const [index, event] of events.entries()) {
            expect(event.value).toBeCloseTo(1000 + 2000 * event.time, 9);
            expect(event.time - (events[index - 1]?.time ?? 0)).toBeLessThanOrEqual(0.005 + 1e-9);
        }
    });

    it('anchors before moving again so a ramp never stretches across a flat stretch', () => {
        const { graph, advance } = playAutomated({ followed: ['filterCutoff'] });

        renderAll(advance, (_param, time) => (time < 0.3 - 1e-6 ? 1000 : 2000));

        expect(filterOf(graph).frequency.events).toEqual([
            { method: 'setValueAtTime', value: 1000, time: 0 },
            { method: 'setValueAtTime', value: 1000, time: expect.closeTo(0.295, 9) },
            { method: 'linearRampToValueAtTime', value: 2000, time: expect.closeTo(0.3, 9) },
        ]);
    });

    it('keeps following the gain lane through the release ramp', () => {
        const { graph, advance } = playAutomated({ followed: ['gain'] });

        renderAll(advance, (_param, time) => (time < 0.45 - 1e-6 ? 0.4 : 0.8));

        expect(levelAt(envelopeOf(graph), 0.45)).toBeCloseTo(0.8 * 0.5 * 0.5, 9);
        expect(levelAt(envelopeOf(graph), 0.5)).toBe(0);
    });

    it('keeps the MPE slide resonance over the lane', () => {
        const { graph, advance } = playAutomated({ followed: ['filterResonance'], mpe: { slide: 127 } });

        renderAll(advance, () => 3);

        expect(filterOf(graph).Q.events).toEqual([{ method: 'setValueAtTime', value: 20, time: 0 }]);
    });

    it('holds the vibrato depth at zero while the followed rate is zero', () => {
        const { graph, advance } = playAutomated({ followed: ['vibratoRate'], params: { vibratoDepth: 30 } });

        renderAll(advance, (_param, time) => (time < 0.2 - 1e-6 ? 5 : 0));

        const depth = levelAfter(lfoOf(graph));
        expect(levelAt(depth, 0.15)).toBeCloseTo(30, 9);
        expect(levelAt(depth, 0.2)).toBe(0);
        expect(levelAt(depth, 0.4)).toBe(0);
    });

    it.each([
        { stage: 'attack', params: { attack: 2 }, duration: 0.1 },
        { stage: 'decay', params: { attack: 0.2, decay: 0.5 }, duration: 0.3 },
        { stage: 'sustain', params: {}, duration: 0.4 },
    ])("keeps today's envelope when the note is released in its $stage", ({ params, duration }) => {
        const today = envelopeOf(playStatic(params, duration));
        const { graph, advance } = playAutomated({ followed: ['gain'], params, duration });

        renderAll(advance, () => 0.4);

        for (const event of today.events) {
            expect(levelAt(envelopeOf(graph), event.time)).toBeCloseTo(event.value, 9);
        }
        expect(envelopeOf(graph).events.at(-1)).toEqual(
            expect.objectContaining({ value: 0, time: expect.closeTo(duration + 0.1, 9) })
        );
    });

    it("keeps today's filter envelope under a followed cutoff that does not move", () => {
        const { graph, advance } = playAutomated({
            followed: ['filterCutoff'],
            params: { attack: 0.1, decay: 0.1, filterEnvAmount: 3000 },
        });

        renderAll(advance, () => 1000);

        const frequency = filterOf(graph).frequency;
        expect(levelAt(frequency, 0)).toBe(4000);
        expect(levelAt(frequency, 0.1)).toBeCloseTo(4000, 9);
        expect(levelAt(frequency, 0.15)).toBeCloseTo(2000, 9);
        expect(levelAt(frequency, 0.2)).toBeCloseTo(1000, 9);
    });
});

/** baseParams at velocity 127: peak 0.4, sustain 0.2, note-off at 0.4, release end at 0.5. */
describe('scheduleAutomatedNote when no further advance comes', () => {
    const steady: ValueAt = (param) => (param === 'release' ? 0.1 : 0.4);

    it.each([
        { stage: 'before the note-off', followed: 'gain', untilTime: 0.2 },
        { stage: 'during the release', followed: 'gain', untilTime: 0.45 },
        { stage: 'before the note-off, following release', followed: 'release', untilTime: 0.2 },
    ] as const)('ends the envelope on time when the last advance stops $stage', ({ followed, untilTime }) => {
        const { graph, advance } = playAutomated({ followed: [followed] });

        expect(advance({ valueAt: steady, untilTime })).toBe(false);

        const envelope = envelopeOf(graph);
        expect(levelAt(envelope, 0.3)).toBeCloseTo(0.2, 9);
        expect(levelAt(envelope, 0.45)).toBeCloseTo(0.1, 9);
        expect(levelAt(envelope, 0.5)).toBe(0);
        expect(levelAt(envelope, 5)).toBe(0);
    });

    it('ends the envelope on time when the last advance stops during the attack', () => {
        const { graph, advance } = playAutomated({ followed: ['gain'], params: { attack: 0.4 } });

        advance({ valueAt: steady, untilTime: 0.1 });

        expect(levelAt(envelopeOf(graph), 0.3)).toBeGreaterThan(0);
        expect(levelAt(envelopeOf(graph), 0.5)).toBe(0);
        expect(levelAt(envelopeOf(graph), 5)).toBe(0);
    });

    it.each<{
        stage: string;
        params: Partial<BuiltinSynthParams>;
        duration: number;
        untilTime: number;
        levels: [time: number, level: number][];
    }>([
        {
            stage: 'a note starts just before the window end',
            params: {},
            duration: 0.4,
            untilTime: 0.001,
            levels: [
                [0.005, 0.2],
                [0.01, 0.4],
                [0.02, 0.3],
                [0.03, 0.2],
                [0.4, 0.2],
                [0.45, 0.1],
                [0.5, 0],
            ],
        },
        {
            stage: 'the last advance stops mid-decay',
            params: { decay: 0.2 },
            duration: 0.4,
            untilTime: 0.1,
            levels: [
                [0.11, 0.3],
                [0.21, 0.2],
                [0.4, 0.2],
                [0.45, 0.1],
                [0.5, 0],
            ],
        },
        {
            stage: 'the note ends before its attack does',
            params: { attack: 0.4 },
            duration: 0.1,
            untilTime: 0.02,
            levels: [
                [0.05, 0.1],
                [0.1, 0.2],
                [0.15, 0.1],
                [0.2, 0],
            ],
        },
    ])('plays the rest of the envelope on time when $stage', ({ params, duration, untilTime, levels }) => {
        const { graph, advance } = playAutomated({ followed: ['gain'], params, duration });

        advance({ valueAt: steady, untilTime });

        for (const [time, level] of levels) {
            expect(levelAt(envelopeOf(graph), time), `level at ${time} s`).toBeCloseTo(level, 9);
        }
    });

    it('leaves no provisional event behind when the scheduler keeps up through every stage', () => {
        const followed: BuiltinSynthAutomatableParam[] = ['attack', 'decay', 'sustain', 'release', 'gain'];
        const lanes: ValueAt = (param, time) => (param === 'gain' ? 0.4 + time : movingStages(param, time));
        const whole = playAutomated({ followed });
        renderAll(whole.advance, lanes);
        const stepped = playAutomated({ followed });

        for (let slice = 1; slice <= 400; slice++) {
            // The clock trails each slice, as a scheduler that keeps up does.
            stepped.graph.clock.now = slice * 0.0035 - 0.01;
            stepped.advance({ valueAt: lanes, untilTime: slice * 0.0035 });
        }

        expect(envelopeOf(stepped.graph).events).toEqual(envelopeOf(whole.graph).events);
    });

    it('keeps the full sustain up to note-off when a slice ends within one step after it', () => {
        const { graph, advance } = playAutomated({ followed: ['release'] });

        advance({ valueAt: steady, untilTime: 0.402 });

        const envelope = envelopeOf(graph);
        expect(levelAt(envelope, 0.3)).toBeCloseTo(0.2, 9);
        expect(levelAt(envelope, 0.4)).toBeCloseTo(0.2, 9);
        expect(levelAt(envelope, 0.45)).toBeCloseTo(0.1, 9);
        expect(levelAt(envelope, 0.5)).toBe(0);
    });

    it.each([
        { stage: 'before the note-off', untilTime: 0.2, resumedAt: 0.42 },
        { stage: 'during the release', untilTime: 0.45, resumedAt: 0.46 },
    ])(
        'writes nothing more when an advance arrives after the ending written $stage has begun',
        ({ untilTime, resumedAt }) => {
            const { graph, advance } = playAutomated({
                followed: ['gain', 'filterCutoff', 'release'],
                params: { osc2Mix: 0.5 },
            });
            advance({ valueAt: steady, untilTime });
            const written = allParams(graph).map((param) => [...param.events]);
            graph.clock.now = resumedAt;

            const finished = advance({ valueAt: () => 4000, untilTime: resumedAt + 0.1 });

            expect(finished).toBe(true);
            expect(advance({ valueAt: () => 4000, untilTime: 2 })).toBe(true);
            expect(allParams(graph).map((param) => param.events)).toEqual(written);
            for (const oscillator of graph.oscillators) {
                expect(oscillator.stops.at(-1)).toBeCloseTo(0.51, 9);
            }
        }
    );

    it('resumes the lane when an advance arrives before the written ending has begun', () => {
        const rising: ValueAt = (_param, time) => 0.4 + time;
        const whole = playAutomated({ followed: ['gain'] });
        renderAll(whole.advance, rising);
        const late = playAutomated({ followed: ['gain'] });
        late.advance({ valueAt: rising, untilTime: 0.2 });
        late.graph.clock.now = 0.35;

        expect(renderAll(late.advance, rising)).toBe(true);

        expect(envelopeOf(late.graph).events).toEqual(envelopeOf(whole.graph).events);
    });

    it('writes the same calls in two advances as in one with a followed release and no sustain', () => {
        const params = { sustain: 0 };
        const whole = playAutomated({ followed: ['release'], params });
        renderAll(whole.advance, steady);

        for (const untilTime of [0.2, 0.402, 0.41, 0.45]) {
            const split = playAutomated({ followed: ['release'], params });
            split.advance({ valueAt: steady, untilTime });
            renderAll(split.advance, steady);

            expect(envelopeOf(split.graph).events, `split at ${untilTime} s`).toEqual(envelopeOf(whole.graph).events);
        }
    });

    it('writes the same calls wherever a slice boundary falls across a note-off with gain moving after it', () => {
        const moving: ValueAt = (_param, time) => (time <= 0.4 ? 0.4 : 0.4 + 2 * (time - 0.4));
        const whole = playAutomated({ followed: ['gain'] });
        renderAll(whole.advance, moving);
        const boundaries = Array.from({ length: 61 }, (_unused, index) => 0.39 + index * 0.0005);

        for (const boundary of boundaries) {
            const split = playAutomated({ followed: ['gain'] });
            split.advance({ valueAt: moving, untilTime: boundary });
            split.advance({ valueAt: moving, untilTime: boundary + 0.0025 });
            renderAll(split.advance, moving);

            expect(envelopeOf(split.graph).events, `boundary at ${boundary} s`).toEqual(envelopeOf(whole.graph).events);
        }
    });
});

describe('scheduleAutomatedNote stored stage times of zero', () => {
    // Attack and decay floored together shift the decay end by both: 0.5 ms of attack at this velocity, 1 ms of decay.
    it.each([
        { name: 'attack', params: { attack: 0 }, within: 0.001 },
        { name: 'decay', params: { decay: 0 }, within: 0.001 },
        { name: 'release', params: { release: 0 }, within: 0.001 },
        { name: 'attack, decay and release', params: { attack: 0, decay: 0, release: 0 }, within: 0.0015 },
    ])('keeps in time with the static voice with a stored $name of 0 under a gain lane', ({ params, within }) => {
        const today = envelopeOf(playStatic(params));
        const { graph, advance } = playAutomated({ followed: ['gain'], params });

        renderAll(advance, () => 0.4);

        const step = 0.000125;
        const reach = Math.round(within / step);
        // The level the static voice reads anywhere within `within` of each sample: no blip above it, no hole below.
        for (let sample = 0; sample <= 4200; sample++) {
            const sampled = Array.from({ length: 2 * reach + 1 }, (_unused, index) =>
                levelAt(today, (sample - reach + index) * step)
            );
            // Its own points too: a stored 0 makes it jump off a level that no sample time reads.
            const corners = today.events.filter((event) => Math.abs(event.time - sample * step) <= within + 1e-9);
            const nearby = [...sampled, ...corners.map((event) => event.value)];
            const level = levelAt(envelopeOf(graph), sample * step);
            expect(level, `level at ${sample * step} s`).toBeGreaterThanOrEqual(Math.min(...nearby) - 1e-9);
            expect(level, `level at ${sample * step} s`).toBeLessThanOrEqual(Math.max(...nearby) + 1e-9);
        }
        expect(levelAt(envelopeOf(graph), 0.2)).toBeCloseTo(0.2, 9);
    });
});

/** Stage values that keep moving, so reading any of them late gives a different envelope. */
const movingStages: ValueAt = (param, time) => {
    if (param === 'attack') {
        return 0.04 + time;
    }
    if (param === 'decay') {
        return 0.02 + time;
    }
    if (param === 'sustain') {
        return 0.5 - time;
    }
    return 0.1 + time / 2;
};

describe('scheduleAutomatedNote latched parameters', () => {
    it('takes attack at the note start', () => {
        const { graph, advance } = playAutomated({ followed: ['attack'] });

        renderAll(advance, movingStages);

        expect(levelAt(envelopeOf(graph), 0.01)).toBeCloseTo(0.2, 9);
        expect(levelAt(envelopeOf(graph), 0.02)).toBeCloseTo(0.4, 9);
    });

    it('takes decay at the end of the attack', () => {
        const { graph, advance } = playAutomated({ followed: ['decay'] });

        renderAll(advance, movingStages);

        // Attack ends at 0.01, so decay is 0.03 and ends at 0.04.
        expect(levelAt(envelopeOf(graph), 0.025)).toBeCloseTo(0.3, 9);
        expect(levelAt(envelopeOf(graph), 0.04)).toBeCloseTo(0.2, 9);
    });

    it('takes sustain at the end of the attack', () => {
        const { graph, advance } = playAutomated({ followed: ['sustain'] });

        renderAll(advance, movingStages);

        expect(levelAt(envelopeOf(graph), 0.03)).toBeCloseTo(0.4 * 0.49, 9);
        expect(levelAt(envelopeOf(graph), 0.4)).toBeCloseTo(0.4 * 0.49, 9);
    });

    it('takes release at note-off', () => {
        const { graph, advance } = playAutomated({ followed: ['release'] });

        renderAll(advance, movingStages);

        // Release is 0.3 at the 0.4 note-off.
        expect(levelAt(envelopeOf(graph), 0.55)).toBeCloseTo(0.1, 9);
        expect(envelopeOf(graph).events.at(-1)).toEqual(
            expect.objectContaining({ value: 0, time: expect.closeTo(0.7, 9) })
        );
    });

    it('takes the filter decay at the end of the filter attack, which velocity does not scale', () => {
        const { graph, advance } = playAutomated({
            followed: ['attack', 'decay'],
            params: { filterEnvAmount: 1000 },
        });

        renderAll(advance, movingStages);

        // Filter attack ends at 0.04, so its decay is 0.06 and ends at 0.1.
        const frequency = filterOf(graph).frequency;
        expect(levelAt(frequency, 0.04)).toBeCloseTo(2000, 9);
        expect(levelAt(frequency, 0.07)).toBeCloseTo(2000 * Math.SQRT1_2, 9);
        expect(levelAt(frequency, 0.1)).toBeCloseTo(1000, 9);
    });
});

const everyParam: readonly BuiltinSynthAutomatableParam[] = [
    'attack',
    'decay',
    'sustain',
    'release',
    'filterCutoff',
    'filterResonance',
    'filterEnvAmount',
    'detune',
    'gain',
    'osc2Detune',
    'osc2Mix',
    'subOscLevel',
    'noiseLevel',
    'vibratoRate',
    'vibratoDepth',
    'stereoSpread',
];

const wobble: ValueAt = (param, time) => {
    const phase = Math.sin(time * 40 + everyParam.indexOf(param));
    const centre = param === 'filterCutoff' || param === 'filterEnvAmount' ? 2000 : 0.3;
    return time > 0.2 && time < 0.3 ? centre : centre * (1 + phase / 2);
};

describe('scheduleAutomatedNote advancing', () => {
    it('writes the same calls for one advance to the end as for many small ones', () => {
        const whole = playAutomated({ followed: everyParam });
        renderAll(whole.advance, wobble);

        const stepped = playAutomated({ followed: everyParam });
        let finished = false;
        for (let slice = 1; slice <= 400 && !finished; slice++) {
            // The clock trails each slice, as a scheduler that keeps up does.
            stepped.graph.clock.now = slice * 0.0035 - 0.01;
            finished = stepped.advance({ valueAt: wobble, untilTime: slice * 0.0035 });
        }

        expect(finished).toBe(true);
        expect(envelopeOf(stepped.graph).cancels.length).toBeGreaterThan(50);
        // The fake applies each cancel, so what is left is what the audio engine would play.
        expect(allParams(stepped.graph).map((param) => param.events)).toEqual(
            allParams(whole.graph).map((param) => param.events)
        );
        expect(stepped.graph.oscillators.map((oscillator) => oscillator.stops)).toEqual(
            whole.graph.oscillators.map((oscillator) => oscillator.stops)
        );
        expect(envelopeOf(whole.graph).events.length).toBeGreaterThan(50);
    });

    it('never cancels anything when one advance reaches the end', () => {
        const { graph, advance } = playAutomated({ followed: everyParam });

        expect(renderAll(advance, wobble)).toBe(true);

        expect(allParams(graph).flatMap((param) => param.cancels)).toEqual([]);
    });

    it('writes nothing at or past the slice end', () => {
        const { graph, advance } = playAutomated({ followed: ['filterCutoff'] });

        const finished = advance({ valueAt: (_param, time) => 1000 + time, untilTime: 0.02 });

        expect(finished).toBe(false);
        expect(filterOf(graph).frequency.events.at(-1)!.time).toBeCloseTo(0.015, 9);
    });

    it('stops its sources at the longest release, then at the true end once release is latched', () => {
        const { graph, advance } = playAutomated({
            followed: ['release'],
            params: { osc2Mix: 0.5, subOscLevel: 0.2, noiseLevel: 0.2, vibratoRate: 5, vibratoDepth: 10 },
        });
        const sources = [...graph.oscillators, ...graph.bufferSources];
        expect(sources).toHaveLength(5);
        for (const source of sources) {
            expect(source.stops).toEqual([expect.closeTo(5.41, 9)]);
        }

        advance({ valueAt: () => 1, untilTime: 0.41 });

        for (const source of sources) {
            expect(source.stops).toEqual([expect.closeTo(5.41, 9), expect.closeTo(1.41, 9)]);
        }
    });

    it('writes nothing once the voice has ended', () => {
        const { graph, source, advance } = playAutomated({ followed: ['filterCutoff'] });
        advance({ valueAt: () => 1000, untilTime: 0.1 });
        const written = filterOf(graph).frequency.events.length;
        source.onended?.(new Event('ended'));

        const finished = advance({ valueAt: () => 4000, untilTime: 1 });

        expect(finished).toBe(true);
        expect(filterOf(graph).frequency.events).toHaveLength(written);
    });

    it('reports finished, and stays finished, past the release end', () => {
        const { graph, advance } = playAutomated({ followed: ['filterCutoff'] });

        expect(renderAll(advance, (_param, time) => 1000 + time)).toBe(true);
        const written = filterOf(graph).frequency.events.length;

        expect(renderAll(advance, () => 4000)).toBe(true);
        expect(filterOf(graph).frequency.events).toHaveLength(written);
    });

    it("leaves every AudioParam no followed parameter reaches on today's writes", () => {
        const layers = { osc2Mix: 0.5, subOscLevel: 0.2, noiseLevel: 0.2, stereoSpread: 0.5, filterEnvAmount: 500 };
        const today = playStatic(layers);
        const { graph, advance } = playAutomated({ followed: ['filterResonance'], params: layers });

        renderAll(advance, () => 4);

        const others = (voice: Graph) =>
            allParams(voice)
                .filter((param) => param !== filterOf(voice).Q)
                .map((param) => param.events);
        expect(others(graph)).toEqual(others(today));
    });

    it('builds the second oscillator for a followed mix that starts at zero', () => {
        const { graph } = playAutomated({ followed: ['osc2Mix'] });

        expect(graph.oscillators).toHaveLength(2);
        expect(graph.panners).toHaveLength(0);
    });
});

/** What the lanes hold, each away from the value the device stores for the same parameter. */
const laneValues: Record<BuiltinSynthAutomatableParam, number> = {
    attack: 0.06,
    decay: 0.1,
    sustain: 0.6,
    release: 0.1,
    filterCutoff: 1200,
    filterResonance: 4,
    filterEnvAmount: 1500,
    detune: 9,
    gain: 0.5,
    osc2Detune: 13,
    osc2Mix: 0.35,
    subOscLevel: 0.25,
    noiseLevel: 0.4,
    vibratoRate: 6,
    vibratoDepth: 18,
    stereoSpread: 0.7,
};

/** Every layer and vibrato on, so a followed voice and a static one build the same nodes. */
const storedParams: BuiltinSynthParams = {
    ...baseParams,
    attack: 0.04,
    decay: 0.2,
    sustain: 0.3,
    release: 0.2,
    filterCutoff: 3000,
    filterResonance: 1,
    filterEnvAmount: 600,
    detune: 2,
    gain: 0.3,
    osc2Detune: 4,
    osc2Mix: 0.6,
    subOscLevel: 0.5,
    noiseLevel: 0.7,
    vibratoRate: 3,
    vibratoDepth: 8,
    vibratoDelay: 0.05,
    stereoSpread: 0.3,
    filterVelocitySensitivity: 1,
};

/** A note on which velocity, clip gain, pitch, bend and pressure each change what is written. */
const expressiveNote = {
    destination,
    pitch: 57,
    startTime: 0,
    velocity: 64,
    clipGain: 0.5,
    mpe: { pitchBend: 4096, pitchBendRangeSemitones: 12, pressure: 80 },
};

/** The value these scheduled events give the parameter at `time`, as Web Audio renders them. */
function renderedAt(param: FakeParam, time: number): number {
    let previous = { value: 0, time: 0 };
    for (const event of param.events) {
        if (event.time <= time + 1e-12) {
            previous = event;
            continue;
        }
        const progress = (time - previous.time) / (event.time - previous.time);
        if (event.method === 'linearRampToValueAtTime') {
            return previous.value + (event.value - previous.value) * progress;
        }
        if (event.method === 'exponentialRampToValueAtTime') {
            return previous.value * (event.value / previous.value) ** progress;
        }
        return previous.value;
    }
    return previous.value;
}

/**
 * The share of its value by which a followed voice may stand off the static one at `time`. It traces an
 * exponential ramp with straight 5 ms segments: with x the ramp's exponent over one segment and
 * m = (e^x - 1) / x, a chord of e^x leaves the curve by at most m * e^(1/m - 1) - 1. Elsewhere both
 * voices write the same straight lines, so only rounding separates them.
 */
function allowedShare(reference: FakeParam, time: number): number {
    const rounding = 1e-9;
    const end = reference.events.findIndex((event) => event.time > time + 1e-12);
    const ramp = reference.events[end];
    const from = reference.events[end - 1];
    if (!from || ramp?.method !== 'exponentialRampToValueAtTime') {
        return rounding;
    }
    const exponent = (0.005 * Math.log(ramp.value / from.value)) / (ramp.time - from.time);
    const slope = Math.expm1(exponent) / exponent;
    return slope * Math.exp(1 / slope - 1) - 1 + rounding;
}

/** Where the two voices' AudioParams first differ, one line for each parameter that does. */
function differences(followed: Graph, reference: Graph, until: number): string[] {
    const followedAll = allParams(followed);
    return allParams(reference).flatMap((expected, index) => {
        for (let sample = 0; sample * 0.00025 <= until + 1e-9; sample++) {
            const time = sample * 0.00025;
            const want = renderedAt(expected, time);
            const got = renderedAt(followedAll[index]!, time);
            if (Math.abs(got - want) > Math.max(1, Math.abs(want)) * allowedShare(expected, time)) {
                return [`parameter ${index} at ${time} s: ${got}, static ${want}`];
            }
        }
        return [];
    });
}

/** The oscillators whose detune the vibrato depth reaches. */
function vibratoRouting(graph: Graph): number[] {
    const depth = graph.gains.find((node) => node.outputs.includes(graph.oscillators[0]!.detune))!;
    return depth.outputs.map((output) => graph.oscillators.findIndex((oscillator) => oscillator.detune === output));
}

describe.each([
    { stage: 'attack', duration: 0.02 },
    { stage: 'decay', duration: 0.09 },
    { stage: 'sustain', duration: 0.5 },
])('scheduleAutomatedNote against the static voice, released in its $stage', ({ duration }) => {
    it.each([
        ...everyParam.map((param) => ({ name: param, followed: [param] })),
        { name: 'all', followed: everyParam },
    ])('sounds as the static voice set to the lane values when following $name', ({ followed }) => {
        const params = structuredClone(storedParams);
        for (const param of followed) {
            params[param] = laneValues[param];
        }
        const reference = makeFakeContext();
        scheduleNote(
            reference.ctx,
            destination,
            expressiveNote.pitch,
            expressiveNote.startTime,
            duration,
            expressiveNote.velocity,
            params,
            expressiveNote.mpe,
            expressiveNote.clipGain
        );
        const graph = makeFakeContext();
        const { advance } = scheduleAutomatedNote({
            ...expressiveNote,
            ctx: graph.ctx,
            duration,
            params: storedParams,
            followedParams: new Set(followed),
        });

        renderAll(advance, (param) => laneValues[param]);

        expect(allParams(graph)).toHaveLength(allParams(reference).length);
        expect(differences(graph, reference, duration + params.release)).toEqual([]);
        expect(vibratoRouting(reference)).toEqual([0, 1, 2]);
        expect(vibratoRouting(graph)).toEqual([0, 1, 2]);
    });
});
