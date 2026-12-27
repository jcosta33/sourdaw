import { afterEach, describe, it, expect, vi } from 'vitest';

import { type DrumVoiceType } from '../../models/DrumSynthTypes';
import { scheduleDrumVoice } from '../drumSynthVoices';

// --- Minimal fake Web Audio graph ---------------------------------------
// jsdom has no Web Audio APIs. Each created node records whether it is still
// connected; the last-source `onended` handler should disconnect every node in
// the voice graph. A test fires the recorded `onended` callbacks and asserts
// that no node is left connected — the teardown discipline mirrored from
// the built-in synth scheduler.

type FakeNode = {
    connected: boolean;
    disconnect: () => void;
    connect: (dest: unknown) => unknown;
};

type FakeSource = FakeNode & {
    start: (time: number) => void;
    stop: (time: number) => void;
    onended: null | (() => void);
};

type FakeContext = {
    ctx: BaseAudioContext;
    /** Every node created in this graph (sources, gains, filters, shapers). */
    nodes: FakeNode[];
    /** Just the scheduled sources, which carry the `onended` teardown hook. */
    sources: FakeSource[];
    /** The channel data of every buffer `createBuffer` handed out, in order. */
    buffers: Float32Array[];
};

function makeParam() {
    return {
        value: 0,
        setValueAtTime: () => {},
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
    };
}

function makeFakeContext(sampleRate = 48000): FakeContext {
    const nodes: FakeNode[] = [];
    const sources: FakeSource[] = [];
    const buffers: Float32Array[] = [];

    // Each factory returns the SAME object it registers, so when the engine sets
    // `onended` or calls `disconnect()` it mutates the tracked node — never a copy.
    function makeNode(): FakeNode {
        const node: FakeNode = {
            connected: true,
            disconnect: () => {
                node.connected = false;
            },
            connect: (dest: unknown) => dest,
        };
        nodes.push(node);
        return node;
    }

    function makeSource(): FakeSource {
        const source = makeNode() as FakeSource;
        source.start = () => {};
        source.stop = () => {};
        source.onended = null;
        sources.push(source);
        return source;
    }

    function makeOscillator() {
        return Object.assign(makeSource(), { type: 'sine', frequency: makeParam(), detune: makeParam() });
    }

    function makeBufferSource() {
        return Object.assign(makeSource(), { buffer: null });
    }

    function makeGain() {
        return Object.assign(makeNode(), { gain: makeParam() });
    }

    function makeFilter() {
        return Object.assign(makeNode(), { type: 'lowpass', frequency: makeParam(), Q: makeParam() });
    }

    function makeShaper() {
        return Object.assign(makeNode(), { curve: null, oversample: 'none' });
    }

    function makeBuffer(_channels: number, length: number) {
        const data = new Float32Array(length);
        buffers.push(data);
        return { getChannelData: () => data };
    }

    const ctx = {
        sampleRate,
        currentTime: 0,
        createOscillator: makeOscillator,
        createBufferSource: makeBufferSource,
        createGain: makeGain,
        createBiquadFilter: makeFilter,
        createWaveShaper: makeShaper,
        createBuffer: makeBuffer,
    } as unknown as BaseAudioContext;

    return { ctx, nodes, sources, buffers };
}

const ALL_VOICES: DrumVoiceType[] = [
    'kick',
    'snare',
    'clap',
    'closed-hh',
    'open-hh',
    'tom-low',
    'tom-mid',
    'tom-high',
    'cowbell',
    'rimshot',
    'conga-low',
    'conga-mid',
    'conga-high',
    'maracas',
    'clave',
];

describe('drumSynthVoices — node teardown on source end', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each(ALL_VOICES)('disconnects every node of the %s voice once its sources end', (voice) => {
        const { ctx, nodes, sources } = makeFakeContext();
        const destination = { connect: () => {}, disconnect: () => {} } as unknown as AudioNode;

        scheduleDrumVoice(ctx, destination, voice, 0, 100);

        // Before the sources end, the graph is connected and at least one source
        // carries a teardown handler.
        expect(nodes.length).toBeGreaterThan(0);
        const sourcesWithTeardown = sources.filter((source) => source.onended !== null);
        expect(sourcesWithTeardown.length).toBeGreaterThan(0);

        // Fire every source's onended (the engine schedules them via osc.stop()).
        for (const source of sources) {
            source.onended?.();
        }

        // Every node created for this voice must be disconnected — none may leak.
        const stillConnected = nodes.filter((node) => node.connected);
        expect(stillConnected).toEqual([]);
    });

    it.each(ALL_VOICES)('attaches no onended handler for the %s voice on OfflineAudioContext', (voice) => {
        class FakeOfflineAudioContext {}
        vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);

        const { ctx, nodes, sources } = makeFakeContext();
        Object.setPrototypeOf(ctx, OfflineAudioContext.prototype);
        const destination = { connect: () => {}, disconnect: () => {} } as unknown as AudioNode;

        scheduleDrumVoice(ctx, destination, voice, 0, 100);

        expect(nodes.length).toBeGreaterThan(0);
        expect(sources.length).toBeGreaterThan(0);
        expect(sources.every((source) => source.onended === null)).toBe(true);
    });
});

// Voices that sound together (a snare under a clap, a rimshot with maracas) must
// not carry the same noise, or they sum coherently instead of as independent
// sources. And each voice's noise must repeat on every fresh context, so an
// export of the same project is the same samples.
describe('drumSynthVoices — noise buffers', () => {
    const NOISE_VOICES: DrumVoiceType[] = ['rimshot', 'maracas', 'snare', 'clap'];
    const COMMON_PREFIX = 2400;
    const MAX_CORRELATION = 0.1;
    const destination = { connect: () => {}, disconnect: () => {} } as unknown as AudioNode;

    function noiseOf(voice: DrumVoiceType): Float32Array {
        const { ctx, buffers } = makeFakeContext();
        scheduleDrumVoice(ctx, destination, voice, 0, 100);
        const buffer = buffers[0];
        if (!buffer) {
            throw new Error(`the ${voice} voice never created a noise buffer`);
        }
        return buffer;
    }

    function correlation(a: Float32Array, b: Float32Array, length: number): number {
        let dot = 0;
        let energyA = 0;
        let energyB = 0;
        for (let i = 0; i < length; i++) {
            dot += a[i]! * b[i]!;
            energyA += a[i]! * a[i]!;
            energyB += b[i]! * b[i]!;
        }
        return dot / Math.sqrt(energyA * energyB);
    }

    const PAIRS = NOISE_VOICES.flatMap((first, index) =>
        NOISE_VOICES.slice(index + 1).map((second) => [first, second] as const)
    );

    it.each(PAIRS)('gives %s and %s uncorrelated noise over their common prefix', (first, second) => {
        const a = noiseOf(first);
        const b = noiseOf(second);
        const overlap = Math.min(a.length, b.length, COMMON_PREFIX);

        expect(Math.abs(correlation(a, b, overlap))).toBeLessThan(MAX_CORRELATION);
    });

    it.each(NOISE_VOICES)('repeats the %s noise exactly on a second fresh context', (voice) => {
        expect(Array.from(noiseOf(voice))).toEqual(Array.from(noiseOf(voice)));
    });
});
