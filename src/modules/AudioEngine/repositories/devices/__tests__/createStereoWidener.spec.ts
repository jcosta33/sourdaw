import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createMockAudioContext } from '../../../../../helpers/__tests__/audioContext.mock';
import { createStereoWidener } from '../modulation/createStereoWidener';

describe('createStereoWidener', () => {
    let ctx: ReturnType<typeof createMockAudioContext>;

    beforeEach(() => {
        ctx = createMockAudioContext();
        vi.clearAllMocks();
    });

    it('creates a mid/side stereo-widener device graph', () => {
        const device = createStereoWidener(ctx as never);
        // Splitter + merger for the M/S matrix.
        expect(ctx.createChannelSplitter).toHaveBeenCalledTimes(1);
        expect(ctx.createChannelMerger).toHaveBeenCalledTimes(1);
        // Exactly 16 nodes: the second steep stage, then the legacy filter and the two switch gains, appended last.
        expect(device.nodes).toHaveLength(16);
    });

    it('creates 9 gain nodes for the mid/side matrix and 2 for the Steep Mono Bass switch', () => {
        createStereoWidener(ctx as never);
        // input, output, midSum, sideSum, rightInvert, midGain, sideGain, sideInvert, sideLevel,
        // monoBassSteepGain, monoBassLegacyGain.
        expect(ctx.createGain).toHaveBeenCalledTimes(11);
    });

    it('creates two steep highpass stages and one legacy highpass for the mono-bass side path', () => {
        createStereoWidener(ctx as never);
        expect(ctx.createBiquadFilter).toHaveBeenCalledTimes(3);
    });

    it('cascades two Butterworth highpass stages into a Linkwitz-Riley mono-bass crossover', () => {
        const device = createStereoWidener(ctx as never);
        const namedNodes = device.namedNodes!;
        type FilterLike = { type: string; frequency: { value: number }; Q: { value: number }; connectedTo: unknown[] };
        const first = namedNodes.monoBassFilter as unknown as FilterLike;
        const second = namedNodes.monoBassFilterSecondStage as unknown as FilterLike;
        // Web Audio reads a highpass Q in decibels: Butterworth 1/sqrt(2) is about -3.01 dB.
        const butterworthQDb = 20 * Math.log10(Math.SQRT1_2);
        for (const stage of [first, second]) {
            expect(stage.type).toBe('highpass');
            expect(stage.frequency.value).toBe(200);
            expect(stage.Q.value).toBeCloseTo(butterworthQDb, 12);
        }
        // sideSum -> first stage -> second stage -> steep gain -> sideGain.
        expect((namedNodes.sideSum as unknown as FilterLike).connectedTo).toContain(first);
        expect(first.connectedTo).toEqual([second]);
        expect(second.connectedTo).toEqual([namedNodes.monoBassSteepGain]);
        expect((namedNodes.monoBassSteepGain as unknown as FilterLike).connectedTo).toEqual([namedNodes.sideGain]);
    });

    it('runs the legacy single highpass beside the steep pair, selected off until the switch says otherwise', () => {
        const device = createStereoWidener(ctx as never);
        const namedNodes = device.namedNodes!;
        type NodeLike = { connectedTo: unknown[] };
        const legacy = namedNodes.monoBassLegacyFilter as unknown as NodeLike & {
            type: string;
            frequency: { value: number };
            Q: { value: number };
        };
        const gainOf = (key: string): number => (namedNodes[key] as unknown as { gain: { value: number } }).gain.value;
        // The old graph's response: one highpass at Web Audio's default 1 dB Q.
        expect(legacy.type).toBe('highpass');
        expect(legacy.frequency.value).toBe(200);
        expect(legacy.Q.value).toBe(1);
        // sideSum -> legacy filter -> legacy gain -> sideGain, summed with the steep path.
        expect((namedNodes.sideSum as unknown as NodeLike).connectedTo).toContain(legacy);
        expect(legacy.connectedTo).toEqual([namedNodes.monoBassLegacyGain]);
        expect((namedNodes.monoBassLegacyGain as unknown as NodeLike).connectedTo).toEqual([namedNodes.sideGain]);
        // A new widener starts on Steep Mono Bass.
        expect(gainOf('monoBassSteepGain')).toBe(1);
        expect(gainOf('monoBassLegacyGain')).toBe(0);
    });

    it('appends the later mono-bass nodes so earlier positional indexes do not shift', () => {
        const device = createStereoWidener(ctx as never);
        const namedNodes = device.namedNodes!;
        expect(device.nodes[7]).toBe(namedNodes.midGain);
        expect(device.nodes[8]).toBe(namedNodes.sideGain);
        expect(device.nodes[9]).toBe(namedNodes.monoBassFilter);
        expect(device.nodes[11]).toBe(namedNodes.sideLevel);
        expect(device.nodes[12]).toBe(namedNodes.monoBassFilterSecondStage);
        expect(device.nodes[13]).toBe(namedNodes.monoBassLegacyFilter);
        expect(device.nodes[14]).toBe(namedNodes.monoBassSteepGain);
        expect(device.nodes[15]).toBe(namedNodes.monoBassLegacyGain);
    });

    it('configures the M/S decode matrix gain signs and filter cutoff', () => {
        const device = createStereoWidener(ctx as never);
        // The factory always populates namedNodes.
        const namedNodes = device.namedNodes!;
        const gainNode = (key: string): { value: number } =>
            (namedNodes[key] as unknown as { gain: { value: number } }).gain;
        // Mid/side sum gains are 0.5.
        expect(gainNode('midSum').value).toBe(0.5);
        expect(gainNode('sideSum').value).toBe(0.5);
        // The right-invert and side-invert gains are -1 (sign-flip for subtraction).
        expect(gainNode('rightInvert').value).toBe(-1);
        expect(gainNode('sideInvert').value).toBe(-1);
        // The mono-bass filter is a highpass at 200 Hz.
        const filter = namedNodes.monoBassFilter as unknown as { type: string; frequency: { value: number } };
        expect(filter.type).toBe('highpass');
        expect(filter.frequency.value).toBe(200);
    });

    it('exposes named nodes for mid/side width control, side level, and the bass filter', () => {
        const device = createStereoWidener(ctx as never);
        expect(device.namedNodes).toHaveProperty('midGain');
        expect(device.namedNodes).toHaveProperty('sideGain');
        expect(device.namedNodes).toHaveProperty('sideLevel');
        expect(device.namedNodes).toHaveProperty('monoBassFilter');
        expect(device.namedNodes).toHaveProperty('monoBassFilterSecondStage');
        expect(device.namedNodes).toHaveProperty('input');
        expect(device.namedNodes).toHaveProperty('output');
    });

    it('returns input and output nodes for graph wiring', () => {
        const device = createStereoWidener(ctx as never);
        expect(device.inputNode).toBeDefined();
        expect(device.outputNode).toBeDefined();
        expect(device.inputNode).not.toBe(device.outputNode);
    });
});
