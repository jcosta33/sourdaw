import { afterEach, describe, expect, it, vi } from 'vitest';

import { scheduleDrumVoice } from '../drumSynthVoices';
import { scheduleBuiltinSynthNote } from '../scheduleBuiltinSynthNote';
import { scheduleBuiltinSynthNoteOffline } from '../scheduleBuiltinSynthNoteOffline';

type ParamEvent = { method: string; value: number; time: number; param?: string };

function makeParam(events: ParamEvent[], param?: string) {
    return {
        value: 0,
        setValueAtTime: (value: number, time: number) =>
            events.push({ method: 'setValueAtTime', value, time, ...(param ? { param } : {}) }),
        linearRampToValueAtTime: (value: number, time: number) =>
            events.push({ method: 'linearRampToValueAtTime', value, time, ...(param ? { param } : {}) }),
        exponentialRampToValueAtTime: (value: number, time: number) =>
            events.push({ method: 'exponentialRampToValueAtTime', value, time, ...(param ? { param } : {}) }),
        setTargetAtTime: (value: number, time: number) =>
            events.push({ method: 'setTargetAtTime', value, time, ...(param ? { param } : {}) }),
    };
}

function makeFakeContext() {
    const events: ParamEvent[] = [];

    function makeGain() {
        return {
            gain: makeParam(events, 'gain'),
            connect: (destination: unknown) => destination,
            disconnect: () => {},
        };
    }

    function makeOscillator() {
        return {
            type: 'sawtooth',
            frequency: makeParam(events),
            detune: makeParam(events),
            connect: (destination: unknown) => destination,
            disconnect: () => {},
            start: () => {},
            stop: () => {},
            onended: null as null | (() => void),
        };
    }

    function makeFilter() {
        return {
            type: 'lowpass',
            frequency: makeParam(events, 'filterFrequency'),
            Q: makeParam(events),
            connect: (destination: unknown) => destination,
            disconnect: () => {},
        };
    }

    /** Channel data of every buffer `createBuffer` handed out, in order. */
    const createdBuffers: Float32Array[] = [];

    /** Every buffer a noise source was handed, in assignment order. */
    const playedBuffers: { getChannelData: (channel: number) => Float32Array }[] = [];

    function makeBufferSource() {
        return {
            set buffer(value: { getChannelData: (channel: number) => Float32Array }) {
                playedBuffers.push(value);
            },
            connect: (destination: unknown) => destination,
            disconnect: () => {},
            start: () => {},
            stop: () => {},
            onended: null as null | (() => void),
        };
    }

    const ctx = {
        sampleRate: 48000,
        currentTime: 0,
        createGain: makeGain,
        createOscillator: makeOscillator,
        createBiquadFilter: makeFilter,
        createBufferSource: makeBufferSource,
        createBuffer: (_channels: number, length: number) => {
            const data = new Float32Array(length);
            createdBuffers.push(data);
            return { getChannelData: () => data };
        },
    } as unknown as BaseAudioContext;

    return { ctx, events, playedBuffers, createdBuffers };
}

const destination = { connect: () => {}, disconnect: () => {} } as unknown as AudioNode;

const baseBuiltinSynthParams = {
    waveform: 'sawtooth',
    attack: 0.5,
    decay: 0.2,
    sustain: 0.7,
    release: 0.3,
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
    noiseLevel: 0,
    vibratoRate: 0,
    vibratoDepth: 0,
    vibratoDelay: 0.3,
    stereoSpread: 0,
    filterVelocitySensitivity: 0,
} satisfies Parameters<typeof scheduleBuiltinSynthNote>[0]['params'];

function scheduleWithVelocity(ctx: BaseAudioContext, velocity: number, startTime: number) {
    return scheduleBuiltinSynthNote({
        ctx,
        destination,
        pitch: 69,
        startTime,
        duration: 1,
        velocity,
        params: baseBuiltinSynthParams,
        clipGain: 1,
    });
}

/** A440 (pitch 69) shifted by `semitones`, in Hz. */
function frequencyAfterBend(semitones: number): number {
    return 440 * 2 ** (semitones / 12);
}

function scheduleWithBend(ctx: BaseAudioContext, mpe: Record<string, number> | undefined) {
    return scheduleBuiltinSynthNote({
        ctx,
        destination,
        pitch: 69,
        startTime: 0,
        duration: 1,
        velocity: 100,
        params: baseBuiltinSynthParams,
        mpe,
        clipGain: 1,
    });
}

// audit MD-8, review round 1 — this file used to hold its own
// `MPE_BEND_RANGE_SEMITONES = 48`, so a bend recorded on a controller set to
// ±12 played back four times deeper than it was performed. The range is the
// caller's now.
describe('scheduleBuiltinSynthNote pitch-bend depth', () => {
    function firstFrequency(events: ParamEvent[]): number {
        const event = events.find((candidate) => candidate.method === 'setValueAtTime' && candidate.value > 100);
        return event?.value ?? 0;
    }

    it('bends by the range the caller supplies, not a range of its own', () => {
        const { ctx, events } = makeFakeContext();

        // Half-scale bend at ±12 st is +6 semitones.
        scheduleWithBend(ctx, { pitchBend: 4096, pitchBendRangeSemitones: 12 });

        expect(firstFrequency(events)).toBeCloseTo(frequencyAfterBend(6), 6);
    });

    it('sounds a different pitch for the same wire delta at a different range', () => {
        const shallow = makeFakeContext();
        const deep = makeFakeContext();

        scheduleWithBend(shallow.ctx, { pitchBend: 4096, pitchBendRangeSemitones: 12 });
        scheduleWithBend(deep.ctx, { pitchBend: 4096, pitchBendRangeSemitones: 48 });

        expect(firstFrequency(shallow.events)).toBeCloseTo(frequencyAfterBend(6), 6);
        expect(firstFrequency(deep.events)).toBeCloseTo(frequencyAfterBend(24), 6);
    });

    it('leaves the pitch unbent when the caller supplies no range', () => {
        const { ctx, events } = makeFakeContext();

        scheduleWithBend(ctx, { pitchBend: 4096 });

        expect(firstFrequency(events)).toBeCloseTo(440, 6);
    });

    it('leaves the pitch unbent for a note with no bend', () => {
        const { ctx, events } = makeFakeContext();

        scheduleWithBend(ctx, undefined);

        expect(firstFrequency(events)).toBeCloseTo(440, 6);
    });
});

describe('scheduleBuiltinSynthNote delayed vibrato timing', () => {
    it.each([
        { velocity: 127, zeroUntil: 1.8, fullDepthAt: 1.9 },
        { velocity: 32, zeroUntil: 3.296062992125984, fullDepthAt: 3.396062992125984 },
    ])(
        'uses the velocity-scaled amplitude attack before vibratoDelay at velocity $velocity',
        ({ velocity, zeroUntil, fullDepthAt }) => {
            const { ctx, events } = makeFakeContext();

            scheduleBuiltinSynthNote({
                ctx,
                destination,
                pitch: 69,
                startTime: 0,
                duration: 5,
                velocity,
                params: {
                    ...baseBuiltinSynthParams,
                    attack: 2,
                    vibratoRate: 5,
                    vibratoDepth: 25,
                    vibratoDelay: 0.8,
                },
                clipGain: 1,
            });

            const gainRamps = events.filter(
                (event) => event.param === 'gain' && event.method === 'linearRampToValueAtTime'
            );
            const zeroHold = gainRamps.find((event) => event.value === 0 && event.time < 5);
            const fullDepth = gainRamps.find((event) => event.value === 25);

            expect(zeroHold?.time).toBeCloseTo(zeroUntil, 12);
            expect(fullDepth?.time).toBeCloseTo(fullDepthAt, 12);
        }
    );
});

describe('scheduleBuiltinSynthNote filter velocity sensitivity', () => {
    function getFilterCutoff(events: ParamEvent[]): number {
        const event = events.find(
            (candidate) => candidate.param === 'filterFrequency' && candidate.method === 'setValueAtTime'
        );
        return event?.value ?? 0;
    }

    it('disables velocity sensitivity when filterVelocitySensitivity is 0 (cutoff invariant across velocities)', () => {
        const low = makeFakeContext();
        const high = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx: low.ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 32,
            params: { ...baseBuiltinSynthParams, filterCutoff: 5000, filterVelocitySensitivity: 0 },
            clipGain: 1,
        });

        scheduleBuiltinSynthNote({
            ctx: high.ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 127,
            params: { ...baseBuiltinSynthParams, filterCutoff: 5000, filterVelocitySensitivity: 0 },
            clipGain: 1,
        });

        const cutoffLow = getFilterCutoff(low.events);
        const cutoffHigh = getFilterCutoff(high.events);

        expect(cutoffLow).toBe(5000);
        expect(cutoffHigh).toBe(5000);
        expect(cutoffLow).toBe(cutoffHigh);
    });

    it('scales filter cutoff linearly with velocity when filterVelocitySensitivity is 1', () => {
        function cutoffForVelocity(velocity: number): number {
            const { ctx, events } = makeFakeContext();
            scheduleBuiltinSynthNote({
                ctx,
                destination,
                pitch: 69,
                startTime: 0,
                duration: 1,
                velocity,
                params: { ...baseBuiltinSynthParams, filterCutoff: 5000, filterVelocitySensitivity: 1 },
                clipGain: 1,
            });
            return getFilterCutoff(events);
        }

        expect(cutoffForVelocity(0)).toBe(0);
        expect(cutoffForVelocity(32)).toBeCloseTo(5000 * (32 / 127), 6);
        expect(cutoffForVelocity(63.5)).toBe(2500);
        expect(cutoffForVelocity(127)).toBe(5000);
    });

    it('is continuous near zero sensitivity without jumping down at 0', () => {
        const zeroSens = makeFakeContext();
        const nearZeroSens = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx: zeroSens.ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 32,
            params: { ...baseBuiltinSynthParams, filterCutoff: 5000, filterVelocitySensitivity: 0 },
            clipGain: 1,
        });

        scheduleBuiltinSynthNote({
            ctx: nearZeroSens.ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 32,
            params: { ...baseBuiltinSynthParams, filterCutoff: 5000, filterVelocitySensitivity: 0.001 },
            clipGain: 1,
        });

        const cutoffZero = getFilterCutoff(zeroSens.events);
        const cutoffNearZero = getFilterCutoff(nearZeroSens.events);

        expect(Math.abs(cutoffNearZero - cutoffZero)).toBeLessThan(10);
    });

    it('preserves legacy velocity scaling when filterVelocitySensitivity is undefined', () => {
        const { ctx, events } = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 32,
            params: {
                ...baseBuiltinSynthParams,
                filterCutoff: 5000,
                filterVelocitySensitivity: undefined as unknown as number,
            },
            clipGain: 1,
        });

        const cutoff = getFilterCutoff(events);
        const expected = 5000 * (0.3 + 0.7 * (32 / 127));
        expect(cutoff).toBeCloseTo(expected, 6);
    });
});

describe('scheduleBuiltinSynthNote', () => {
    const startTime = 10;

    it('should attach the amplitude envelope for smooth note release', () => {
        const { ctx } = makeFakeContext();

        const oscillator = scheduleWithVelocity(ctx, 100, 0);

        expect(oscillator._env).toBeDefined();
        expect(oscillator._env).not.toBeNull();
        expect(typeof oscillator._env.gain.setTargetAtTime).toBe('function');
    });

    it('should not schedule envelope or filter events before the note start', () => {
        const { ctx, events } = makeFakeContext();

        scheduleWithVelocity(ctx, 200, startTime);

        const earliest = Math.min(...events.map((event) => event.time));
        expect(earliest).toBeGreaterThanOrEqual(startTime);
    });

    it('should schedule the attack ramp at or after the note start', () => {
        const { ctx, events } = makeFakeContext();

        scheduleWithVelocity(ctx, 200, startTime);

        const attackRamp = events.find((event) => event.method === 'linearRampToValueAtTime' && event.value > 0);
        expect(attackRamp).toBeDefined();
        expect(attackRamp?.time).toBeGreaterThanOrEqual(startTime);
    });

    it('should clamp negative velocity without scheduling past events', () => {
        const { ctx, events } = makeFakeContext();

        scheduleWithVelocity(ctx, -50, startTime);

        const earliest = Math.min(...events.map((event) => event.time));
        expect(earliest).toBeGreaterThanOrEqual(startTime);
    });

    it('should treat over-range velocity like maximum MIDI velocity', () => {
        const over = makeFakeContext();
        scheduleWithVelocity(over.ctx, 200, startTime);
        const maximum = makeFakeContext();
        scheduleWithVelocity(maximum.ctx, 127, startTime);

        expect(over.events).toEqual(maximum.events);
    });
});

describe('scheduleBuiltinSynthNote envelope note-off interruption', () => {
    it('ends attack at note-off without scheduling future attack peak when released during attack', () => {
        const { ctx, events } = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 0.1,
            velocity: 127,
            params: {
                ...baseBuiltinSynthParams,
                attack: 2.0,
                decay: 0.2,
                sustain: 0.7,
                release: 0.3,
                gain: 0.3,
            },
            clipGain: 1,
        });

        const gainEvents = events.filter((event) => event.param === 'gain');

        expect(gainEvents).toEqual([
            { method: 'setValueAtTime', value: 0, time: 0, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0.03, time: 0.1, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0, time: 0.4, param: 'gain' },
        ]);
        expect(gainEvents.some((event) => event.time === 1.0)).toBe(false);
        expect(gainEvents.some((event) => event.value === 0.3)).toBe(false);
        expect(gainEvents.some((event) => event.value === 0.21)).toBe(false);
        const maxGain = Math.max(...gainEvents.map((event) => event.value));
        expect(maxGain).toBe(0.03);
    });

    it('interpolates decay level at note-off when released during decay', () => {
        const { ctx, events } = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 0.35,
            velocity: 127,
            params: {
                ...baseBuiltinSynthParams,
                attack: 0.5,
                decay: 0.5,
                sustain: 0.2,
                release: 0.4,
                gain: 1.0,
            },
            clipGain: 1,
        });

        const gainEvents = events.filter((event) => event.param === 'gain');

        expect(gainEvents).toEqual([
            { method: 'setValueAtTime', value: 0, time: 0, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 1.0, time: 0.25, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: expect.closeTo(0.84), time: 0.35, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0, time: 0.75, param: 'gain' },
        ]);
        expect(gainEvents.some((event) => event.value === 0.2)).toBe(false);
    });

    it('holds at sustain and schedules full ADSR when note duration exceeds decayEnd', () => {
        const { ctx, events } = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 2.0,
            velocity: 127,
            params: {
                ...baseBuiltinSynthParams,
                attack: 0.5,
                decay: 0.5,
                sustain: 0.4,
                release: 0.3,
                gain: 1.0,
            },
            clipGain: 1,
        });

        const gainEvents = events.filter((event) => event.param === 'gain');

        expect(gainEvents).toEqual([
            { method: 'setValueAtTime', value: 0, time: 0, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 1.0, time: 0.25, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0.4, time: 0.75, param: 'gain' },
            { method: 'setValueAtTime', value: 0.4, time: 2.0, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0, time: 2.3, param: 'gain' },
        ]);
    });

    it('does not let later attack peak interrupt release when release is long', () => {
        const { ctx, events } = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 0.1,
            velocity: 127,
            params: {
                ...baseBuiltinSynthParams,
                attack: 2.0,
                decay: 0.2,
                sustain: 0.7,
                release: 2.0,
                gain: 0.3,
            },
            clipGain: 1,
        });

        const gainEvents = events.filter((event) => event.param === 'gain');

        expect(gainEvents).toEqual([
            { method: 'setValueAtTime', value: 0, time: 0, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0.03, time: 0.1, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0, time: 2.1, param: 'gain' },
        ]);
        expect(gainEvents.some((event) => event.time === 1.0)).toBe(false);
    });

    it('schedules a single ramp to peak gain without duplicate ramps when released exactly at attackEnd', () => {
        const { ctx, events } = makeFakeContext();

        scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1.0,
            velocity: 127,
            params: {
                ...baseBuiltinSynthParams,
                attack: 2.0,
                decay: 0.2,
                sustain: 0.7,
                release: 0.3,
                gain: 0.3,
            },
            clipGain: 1,
        });

        const gainEvents = events.filter((event) => event.param === 'gain');

        expect(gainEvents).toEqual([
            { method: 'setValueAtTime', value: 0, time: 0, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0.3, time: 1.0, param: 'gain' },
            { method: 'linearRampToValueAtTime', value: 0, time: 1.3, param: 'gain' },
        ]);
    });
});

describe('scheduleBuiltinSynthNote every layer', () => {
    class FakeAudioBuffer {
        readonly sampleRate = 48000;
        getChannelData(): Float32Array {
            return new Float32Array(4800);
        }
    }

    /** The options each stereo panner was built with, in build order. */
    function stubWebAudioConstructors(): { pan: number }[] {
        const pannerOptions: { pan: number }[] = [];
        class FakeStereoPanner {
            constructor(_context: unknown, options: { pan: number }) {
                pannerOptions.push(options);
            }
            connect() {}
            disconnect() {}
        }
        vi.stubGlobal('StereoPannerNode', FakeStereoPanner);
        vi.stubGlobal('AudioBuffer', FakeAudioBuffer);
        return pannerOptions;
    }

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const richParams = {
        ...baseBuiltinSynthParams,
        attack: 0.2,
        decay: 0.3,
        sustain: 0.5,
        release: 0.4,
        filterCutoff: 2000,
        filterEnvAmount: 3000,
        filterResonance: 7,
        gain: 0.4,
        osc2Mix: 0.5,
        subOscLevel: 0.25,
        noiseLevel: 0.4,
        vibratoRate: 5,
        vibratoDepth: 25,
        vibratoDelay: 0.3,
        stereoSpread: 0.4,
        filterVelocitySensitivity: 1,
    };

    function scheduleRichNote(ctx: BaseAudioContext) {
        scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 2,
            duration: 1,
            velocity: 127,
            params: richParams,
            clipGain: 0.5,
        });
    }

    it('builds the first oscillator left of centre and the second right of it by the stereo spread', () => {
        const pannerOptions = stubWebAudioConstructors();

        scheduleRichNote(makeFakeContext().ctx);

        expect(pannerOptions).toEqual([{ pan: -0.4 }, { pan: 0.4 }]);
    });

    it('schedules exactly these AudioParam calls for one note', () => {
        stubWebAudioConstructors();
        const { ctx, events } = makeFakeContext();

        scheduleRichNote(ctx);

        // Velocity 127 halves the attack to 0.1 s and leaves the cutoff at its setting. Peak gain is
        // 0.4 * 0.5 = 0.2, sustain half of that. The filter holds its peak, 2000 + 3000, for the unscaled
        // 0.2 s attack. Vibrato fades in over 0.1 s from 0.3 s after the amplitude attack.
        const at = (method: string, value: number, time: number, param?: string) => {
            const call = { method, value: expect.closeTo(value, 9), time: expect.closeTo(time, 9) };
            return param ? { ...call, param } : call;
        };
        expect(events).toEqual([
            at('setValueAtTime', 440, 2),
            at('setValueAtTime', 440, 2),
            at('setValueAtTime', 220, 2),
            at('setValueAtTime', 0.2, 2, 'gain'),
            at('exponentialRampToValueAtTime', 0.001, 2.05, 'gain'),
            at('setValueAtTime', 5000, 2, 'filterFrequency'),
            at('setValueAtTime', 5000, 2.2, 'filterFrequency'),
            at('exponentialRampToValueAtTime', 2000, 2.5, 'filterFrequency'),
            at('setValueAtTime', 7, 2),
            at('setValueAtTime', 0, 2, 'gain'),
            at('linearRampToValueAtTime', 0.2, 2.1, 'gain'),
            at('linearRampToValueAtTime', 0.1, 2.4, 'gain'),
            at('setValueAtTime', 0.1, 3, 'gain'),
            at('linearRampToValueAtTime', 0, 3.4, 'gain'),
            at('setValueAtTime', 5, 2),
            at('setValueAtTime', 0, 2, 'gain'),
            at('linearRampToValueAtTime', 0, 2.4, 'gain'),
            at('linearRampToValueAtTime', 25, 2.5, 'gain'),
        ]);
    });
});

// Exports build a fresh context per render, and a new session a fresh module
// graph. The noise layer must draw the same samples each time, or two exports
// of one project differ.
describe('scheduleBuiltinSynthNote noise layer', () => {
    class FakeAudioBuffer {
        readonly sampleRate: number;
        private readonly channel: Float32Array;
        constructor(options: { numberOfChannels: number; length: number; sampleRate: number }) {
            this.sampleRate = options.sampleRate;
            this.channel = new Float32Array(options.length);
        }
        getChannelData(): Float32Array {
            return this.channel;
        }
    }

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    /** The noise the layer plays on a fresh context, from a module instance loaded just now. */
    async function noiseFromFreshModule(): Promise<number[]> {
        vi.resetModules();
        const { scheduleBuiltinSynthNote: schedule } = await import('../scheduleBuiltinSynthNote');
        const { ctx, playedBuffers } = makeFakeContext();
        schedule({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 100,
            params: { ...baseBuiltinSynthParams, noiseLevel: 0.5 },
            clipGain: 1,
        });
        const played = playedBuffers[0];
        if (!played) {
            throw new Error('the noise layer never handed a buffer to its source');
        }
        return Array.from(played.getChannelData(0));
    }

    it('fills the noise buffer with the same samples in every fresh module instance', async () => {
        vi.stubGlobal('AudioBuffer', FakeAudioBuffer);

        const first = await noiseFromFreshModule();
        const second = await noiseFromFreshModule();

        expect(first).toHaveLength(4800);
        // White noise, not a constant or a short cycle.
        expect(new Set(first).size).toBeGreaterThan(1000);
        expect(first.some((sample) => sample > 0)).toBe(true);
        expect(first.some((sample) => sample < 0)).toBe(true);
        expect(second).toEqual(first);
    });

    it('does not duplicate the maracas noise at 48 kHz', async () => {
        vi.stubGlobal('AudioBuffer', FakeAudioBuffer);

        const synthNoise = await noiseFromFreshModule();
        const { ctx, createdBuffers } = makeFakeContext();
        scheduleDrumVoice(ctx, destination, 'maracas', 0, 100);
        const maracas = createdBuffers[0];
        if (!maracas) {
            throw new Error('the maracas voice never created a noise buffer');
        }

        expect(maracas).toHaveLength(synthNoise.length);
        expect(synthNoise).not.toEqual(Array.from(maracas));
    });
});

describe('scheduleBuiltinSynthNote — node teardown on source end', () => {
    type TrackedNode = {
        connected: boolean;
        disconnect: () => void;
        connect: (destination: unknown) => unknown;
    };

    type TrackedSource = TrackedNode & {
        start: () => void;
        stop: () => void;
        onended: null | (() => void);
    };

    function makeTrackedContext() {
        const events: ParamEvent[] = [];
        const nodes: TrackedNode[] = [];
        const sources: TrackedSource[] = [];

        function makeNode(): TrackedNode {
            const node: TrackedNode = {
                connected: true,
                disconnect: () => {
                    node.connected = false;
                },
                connect: (dest: unknown) => dest,
            };
            nodes.push(node);
            return node;
        }

        function makeSource(): TrackedSource {
            const source = makeNode() as TrackedSource;
            source.start = () => {};
            source.stop = () => {};
            source.onended = null;
            sources.push(source);
            return source;
        }

        class FakeStereoPannerNode {
            connected = true;
            disconnect = () => {
                this.connected = false;
            };
            connect = (dest: unknown) => dest;
            constructor() {
                nodes.push(this);
            }
        }
        vi.stubGlobal('StereoPannerNode', FakeStereoPannerNode);

        const ctx = {
            sampleRate: 48000,
            currentTime: 0,
            createGain: () => Object.assign(makeNode(), { gain: makeParam(events, 'gain') }),
            createOscillator: () =>
                Object.assign(makeSource(), {
                    type: 'sawtooth',
                    frequency: makeParam(events),
                    detune: makeParam(events),
                }),
            createBiquadFilter: () =>
                Object.assign(makeNode(), {
                    type: 'lowpass',
                    frequency: makeParam(events, 'filterFrequency'),
                    Q: makeParam(events),
                }),
            createBufferSource: () => Object.assign(makeSource(), { buffer: null }),
            createBuffer: (_channels: number, length: number) => {
                const data = new Float32Array(length);
                return { getChannelData: () => data };
            },
        } as unknown as BaseAudioContext;

        return { ctx, nodes, sources };
    }

    const layeredParams = {
        ...baseBuiltinSynthParams,
        osc2Mix: 0.5,
        stereoSpread: 0.5,
        subOscLevel: 0.2,
        vibratoRate: 5,
        vibratoDepth: 15,
    };

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('disconnects every created node when osc1 ends on a live context', () => {
        const { ctx, nodes, sources } = makeTrackedContext();

        const osc1 = scheduleBuiltinSynthNote({
            ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 100,
            params: layeredParams,
            clipGain: 1,
        });

        expect(nodes.length).toBeGreaterThan(0);
        expect(sources.length).toBeGreaterThan(0);
        expect(osc1.onended).not.toBeNull();

        osc1.onended?.(new Event('ended'));

        const stillConnected = nodes.filter((node) => node.connected);
        expect(stillConnected).toEqual([]);
    });

    it('attaches no onended handler on OfflineAudioContext for direct and offline scheduling', () => {
        class FakeOfflineAudioContext {}
        vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);

        const direct = makeTrackedContext();
        Object.setPrototypeOf(direct.ctx, OfflineAudioContext.prototype);

        const osc1 = scheduleBuiltinSynthNote({
            ctx: direct.ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 100,
            params: layeredParams,
            clipGain: 1,
        });

        expect(direct.nodes.length).toBeGreaterThan(0);
        expect(direct.sources.length).toBeGreaterThan(0);
        expect(osc1.onended).toBeNull();
        expect(direct.sources.every((source) => source.onended === null)).toBe(true);

        const offline = makeTrackedContext();
        Object.setPrototypeOf(offline.ctx, OfflineAudioContext.prototype);

        scheduleBuiltinSynthNoteOffline({
            ctx: offline.ctx,
            destination,
            pitch: 69,
            startTime: 0,
            duration: 1,
            velocity: 100,
            params: layeredParams,
            clipGain: 1,
        });

        expect(offline.nodes.length).toBeGreaterThan(0);
        expect(offline.sources.length).toBeGreaterThan(0);
        expect(offline.sources.every((source) => source.onended === null)).toBe(true);
    });
});
