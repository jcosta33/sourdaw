import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * An export has to null against a repeat of itself, and a range export against
 * the same span of a full export. The noise the built-in drums and the built-in
 * synth play is therefore a function of nothing but the sample rate.
 */

type FakeParam = {
    value: number;
    setValueAtTime: () => void;
    linearRampToValueAtTime: () => void;
    exponentialRampToValueAtTime: () => void;
};

function makeParam(): FakeParam {
    return {
        value: 0,
        setValueAtTime: () => {},
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
    };
}

function makeNode() {
    return { connect: (destination: unknown) => destination, disconnect: () => {} };
}

/** A context whose `createBuffer` keeps every buffer it hands out, so the noise it was filled with can be read back. */
function makeNoiseRecordingContext(sampleRate = 48_000) {
    const buffers: Float32Array[] = [];
    const ctx = {
        sampleRate,
        currentTime: 0,
        createGain: () => ({ ...makeNode(), gain: makeParam() }),
        createOscillator: () => ({
            ...makeNode(),
            type: 'sine',
            frequency: makeParam(),
            detune: makeParam(),
            start: () => {},
            stop: () => {},
            onended: null,
        }),
        createBiquadFilter: () => ({
            ...makeNode(),
            type: 'lowpass',
            frequency: makeParam(),
            Q: makeParam(),
        }),
        createBufferSource: () => ({ ...makeNode(), buffer: null, start: () => {}, stop: () => {}, onended: null }),
        createBuffer: (_channels: number, length: number) => {
            const data = new Float32Array(length);
            buffers.push(data);
            return { getChannelData: () => data, length, sampleRate };
        },
    } as unknown as BaseAudioContext;
    return { ctx, buffers };
}

function describeNoise(samples: Float32Array) {
    let sum = 0;
    for (const sample of samples) {
        sum += sample;
    }
    return {
        min: samples.reduce((lowest, sample) => Math.min(lowest, sample), Infinity),
        max: samples.reduce((highest, sample) => Math.max(highest, sample), -Infinity),
        mean: sum / samples.length,
        distinctFraction: new Set(samples).size / samples.length,
        upperQuarter: samples.filter((sample) => sample > 0.5).length / samples.length,
    };
}

describe('built-in drum noise', () => {
    async function snareNoise(): Promise<Float32Array> {
        const { scheduleDrumVoice } = await import('../drumSynthVoices');
        const { ctx, buffers } = makeNoiseRecordingContext();
        scheduleDrumVoice(ctx, {} as AudioNode, 'snare', 0, 100);
        return buffers[0]!;
    }

    it('fills the same samples on two fresh contexts', async () => {
        const first = await snareNoise();
        const second = await snareNoise();

        expect(first.length).toBe(Math.ceil(48_000 * 0.3));
        expect(Array.from(second)).toEqual(Array.from(first));
    });

    it('is uniform white noise in [-1, 1)', async () => {
        const noise = describeNoise(await snareNoise());

        expect(noise.min).toBeGreaterThanOrEqual(-1);
        expect(noise.max).toBeLessThan(1);
        expect(Math.abs(noise.mean)).toBeLessThan(0.05);
        expect(noise.distinctFraction).toBeGreaterThan(0.5);
        expect(noise.upperQuarter).toBeCloseTo(0.25, 1);
    });
});

describe('built-in synth noise', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    /** The noise a fresh module instance (so, an empty cache) fills for one noisy note. */
    async function synthNoise(): Promise<Float32Array> {
        vi.resetModules();
        const buffers: Float32Array[] = [];
        vi.stubGlobal(
            'AudioBuffer',
            class {
                private readonly data: Float32Array;
                constructor(options: { length: number }) {
                    this.data = new Float32Array(options.length);
                    buffers.push(this.data);
                }
                getChannelData(): Float32Array {
                    return this.data;
                }
            }
        );
        const { scheduleBuiltinSynthNote } = await import('../scheduleBuiltinSynthNote');
        const { ctx } = makeNoiseRecordingContext();
        scheduleBuiltinSynthNote({
            ctx,
            destination: {} as AudioNode,
            pitch: 60,
            startTime: 0,
            duration: 1,
            velocity: 100,
            clipGain: 1,
            params: {
                waveform: 'sawtooth',
                attack: 0.01,
                decay: 0.1,
                sustain: 0.7,
                release: 0.1,
                filterCutoff: 5000,
                filterResonance: 1,
                filterType: 'lowpass',
                filterEnvAmount: 0,
                detune: 0,
                gain: 0.3,
                osc2Waveform: 'sawtooth',
                osc2Detune: 0,
                osc2Mix: 0,
                subOscLevel: 0,
                noiseLevel: 0.5,
                vibratoRate: 0,
                vibratoDepth: 0,
                vibratoDelay: 0.3,
                stereoSpread: 0,
                filterVelocitySensitivity: 0,
            },
        });
        return buffers[0]!;
    }

    it('fills the same samples when the module cache starts empty', async () => {
        const first = await synthNoise();
        const second = await synthNoise();

        expect(first.length).toBe(Math.ceil(48_000 * 0.1));
        expect(Array.from(second)).toEqual(Array.from(first));
    });

    it('is uniform white noise in [-1, 1)', async () => {
        const noise = describeNoise(await synthNoise());

        expect(noise.min).toBeGreaterThanOrEqual(-1);
        expect(noise.max).toBeLessThan(1);
        expect(Math.abs(noise.mean)).toBeLessThan(0.05);
        expect(noise.distinctFraction).toBeGreaterThan(0.5);
        expect(noise.upperQuarter).toBeCloseTo(0.25, 1);
    });
});
