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
        // Exactly 13 nodes in the device graph: the second mono-bass stage is appended last.
        expect(device.nodes).toHaveLength(13);
    });

    it('creates exactly 9 gain nodes for the mid/side matrix', () => {
        createStereoWidener(ctx as never);
        // input, output, midSum, sideSum, rightInvert, midGain, sideGain, sideInvert, sideLevel.
        expect(ctx.createGain).toHaveBeenCalledTimes(9);
    });

    it('creates two highpass biquad stages for the mono-bass side path', () => {
        createStereoWidener(ctx as never);
        expect(ctx.createBiquadFilter).toHaveBeenCalledTimes(2);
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
        // sideSum -> first stage -> second stage -> sideGain.
        expect((namedNodes.sideSum as unknown as FilterLike).connectedTo).toContain(first);
        expect(first.connectedTo).toContain(second);
        expect(second.connectedTo).toContain(namedNodes.sideGain);
        expect(first.connectedTo).not.toContain(namedNodes.sideGain);
    });

    it('appends the second stage so earlier positional indexes do not shift', () => {
        const device = createStereoWidener(ctx as never);
        const namedNodes = device.namedNodes!;
        expect(device.nodes[7]).toBe(namedNodes.midGain);
        expect(device.nodes[8]).toBe(namedNodes.sideGain);
        expect(device.nodes[9]).toBe(namedNodes.monoBassFilter);
        expect(device.nodes[11]).toBe(namedNodes.sideLevel);
        expect(device.nodes[12]).toBe(namedNodes.monoBassFilterSecondStage);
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
