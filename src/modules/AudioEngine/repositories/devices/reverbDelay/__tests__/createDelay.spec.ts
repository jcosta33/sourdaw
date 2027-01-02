import { describe, expect, it } from 'vitest';

import {
    asBaseAudioContext,
    createMockAudioContext,
    type MockAudioContext,
} from '../../../../../../helpers/__tests__/audioContext.mock';
import { applyDelayParams } from '../applyDelayParams';
import { createDelay } from '../createDelay';

const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
const SAMPLE_RATE = 48_000;
const BLOCK_SIZE = 256;

type BiquadCoeffs = {
    b0: number;
    b1: number;
    b2: number;
    a1: number;
    a2: number;
};

type BiquadState = {
    x1: number;
    x2: number;
    y1: number;
    y2: number;
};

type SimulationStats = {
    allFinite: boolean;
    globalPeakL: number;
    globalPeakR: number;
    firstSecondPeakL: number;
    firstSecondPeakR: number;
    lastSecondPeakL: number;
    lastSecondPeakR: number;
};

function getDelayGraphNodes(ctx: MockAudioContext) {
    const gainNodes = ctx.createGain.mock.results.map((entry) => {
        if (entry.type !== 'return') {
            throw new Error('Expected createGain to return a mock gain node');
        }
        return entry.value;
    });
    const delayNodes = ctx.createDelay.mock.results.map((entry) => {
        if (entry.type !== 'return') {
            throw new Error('Expected createDelay to return a mock delay node');
        }
        return entry.value;
    });
    const filterNodes = ctx.createBiquadFilter.mock.results.map((entry) => {
        if (entry.type !== 'return') {
            throw new Error('Expected createBiquadFilter to return a mock filter node');
        }
        return entry.value;
    });
    const [dry, wet, feedback, splitter, merger] = gainNodes;
    const [delay] = delayNodes;
    const [fbLowcut, fbHighcut] = filterNodes;
    if (!dry || !wet || !feedback || !splitter || !merger || !delay || !fbLowcut || !fbHighcut) {
        throw new Error('Expected createDelay to create all eight audio nodes');
    }
    return { splitter, dry, wet, delay, feedback, merger, fbLowcut, fbHighcut };
}

function webAudioBiquadCoeffs(
    type: BiquadFilterType,
    frequency: number,
    qDb: number,
    sampleRate: number
): BiquadCoeffs {
    if (type !== 'highpass' && type !== 'lowpass') {
        throw new Error(`Unsupported filter type: ${type}`);
    }
    const w0 = (2 * Math.PI * frequency) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * 10 ** (qDb / 20));
    const a0 = 1 + alpha;
    const b0 = (type === 'highpass' ? 1 + cosW0 : 1 - cosW0) / 2 / a0;
    const b1 = (type === 'highpass' ? -(1 + cosW0) : 1 - cosW0) / a0;
    return {
        b0,
        b1,
        b2: b0,
        a1: (-2 * cosW0) / a0,
        a2: (1 - alpha) / a0,
    };
}

function createBiquadState(): BiquadState {
    return { x1: 0, x2: 0, y1: 0, y2: 0 };
}

function stepBiquad(state: BiquadState, input: number, coeffs: BiquadCoeffs): number {
    const feedforward = coeffs.b0 * input + coeffs.b1 * state.x1 + coeffs.b2 * state.x2;
    const output = feedforward - coeffs.a1 * state.y1 - coeffs.a2 * state.y2;
    state.x2 = state.x1;
    state.x1 = input;
    state.y2 = state.y1;
    state.y1 = output;
    return output;
}

function simulateDelayGraph(options: {
    seconds: number;
    initialParams: Record<string, number>;
    onBlock?: (blockIndex: number, blockCount: number) => Record<string, number>;
}): SimulationStats {
    const ctx = createMockAudioContext();
    const device = createDelay(asBaseAudioContext(ctx));
    const { dry, wet, delay, feedback, fbLowcut, fbHighcut } = getDelayGraphNodes(ctx);
    applyDelayParams(device, options.initialParams);

    const totalFrames = options.seconds * SAMPLE_RATE;
    const blockCount = Math.ceil(totalFrames / BLOCK_SIZE);
    const delaySamples = Math.max(1, Math.round(delay.delayTime.value * SAMPLE_RATE));
    const bufferLength = delaySamples + 1;
    const bufferL = new Float64Array(bufferLength);
    const bufferR = new Float64Array(bufferLength);
    const lowcutStateL = createBiquadState();
    const highcutStateL = createBiquadState();
    const lowcutStateR = createBiquadState();
    const highcutStateR = createBiquadState();

    let lowcutCoeffs = webAudioBiquadCoeffs(fbLowcut.type, fbLowcut.frequency.value, fbLowcut.Q.value, SAMPLE_RATE);
    let highcutCoeffs = webAudioBiquadCoeffs(fbHighcut.type, fbHighcut.frequency.value, fbHighcut.Q.value, SAMPLE_RATE);

    let writeIndex = 0;
    let allFinite = true;
    let globalPeakL = 0;
    let globalPeakR = 0;
    let firstSecondPeakL = 0;
    let firstSecondPeakR = 0;
    let lastSecondPeakL = 0;
    let lastSecondPeakR = 0;
    const lastSecondStart = totalFrames - SAMPLE_RATE;

    for (let frame = 0; frame < totalFrames; frame++) {
        if (options.onBlock && frame % BLOCK_SIZE === 0) {
            const updatedParams = options.onBlock(Math.floor(frame / BLOCK_SIZE), blockCount);
            applyDelayParams(device, updatedParams);
            lowcutCoeffs = webAudioBiquadCoeffs(fbLowcut.type, fbLowcut.frequency.value, fbLowcut.Q.value, SAMPLE_RATE);
            highcutCoeffs = webAudioBiquadCoeffs(
                fbHighcut.type,
                fbHighcut.frequency.value,
                fbHighcut.Q.value,
                SAMPLE_RATE
            );
        }

        const inputL = frame === 12_000 ? 0.2 : 0;
        const inputR = frame === 12_024 ? -0.1 : 0;
        const readIndex = (writeIndex + bufferLength - delaySamples) % bufferLength;
        const delayedL = bufferL[readIndex] ?? 0;
        const delayedR = bufferR[readIndex] ?? 0;

        const filteredL = stepBiquad(highcutStateL, stepBiquad(lowcutStateL, delayedL, lowcutCoeffs), highcutCoeffs);
        const filteredR = stepBiquad(highcutStateR, stepBiquad(lowcutStateR, delayedR, lowcutCoeffs), highcutCoeffs);

        bufferL[writeIndex] = inputL + feedback.gain.value * filteredL;
        bufferR[writeIndex] = inputR + feedback.gain.value * filteredR;

        const outL = dry.gain.value * inputL + wet.gain.value * delayedL;
        const outR = dry.gain.value * inputR + wet.gain.value * delayedR;
        if (!Number.isFinite(outL) || !Number.isFinite(outR)) {
            allFinite = false;
        }

        const absL = Math.abs(outL);
        const absR = Math.abs(outR);
        globalPeakL = Math.max(globalPeakL, absL);
        globalPeakR = Math.max(globalPeakR, absR);
        if (frame < SAMPLE_RATE) {
            firstSecondPeakL = Math.max(firstSecondPeakL, absL);
            firstSecondPeakR = Math.max(firstSecondPeakR, absR);
        }
        if (frame >= lastSecondStart) {
            lastSecondPeakL = Math.max(lastSecondPeakL, absL);
            lastSecondPeakR = Math.max(lastSecondPeakR, absR);
        }
        writeIndex = (writeIndex + 1) % bufferLength;
    }

    return {
        allFinite,
        globalPeakL,
        globalPeakR,
        firstSecondPeakL,
        firstSecondPeakR,
        lastSecondPeakL,
        lastSecondPeakR,
    };
}

describe('createDelay', () => {
    it('configures Butterworth Q in dB and wires the feedback filter loop', () => {
        const ctx = createMockAudioContext();
        const device = createDelay(asBaseAudioContext(ctx));
        const { splitter, dry, wet, delay, feedback, merger, fbLowcut, fbHighcut } = getDelayGraphNodes(ctx);

        expect(device.inputNode).toBe(splitter);
        expect(device.outputNode).toBe(merger);
        expect(device.nodes).toEqual([splitter, dry, wet, delay, feedback, merger, fbLowcut, fbHighcut]);

        expect(dry.gain.value).toBe(0.7);
        expect(wet.gain.value).toBe(0.3);
        expect(delay.delayTime.value).toBe(0.25);
        expect(feedback.gain.value).toBe(0.4);

        expect(fbLowcut.type).toBe('highpass');
        expect(fbLowcut.frequency.value).toBe(80);
        expect(fbLowcut.Q.value).toBeCloseTo(BUTTERWORTH_Q_DB, 10);

        expect(fbHighcut.type).toBe('lowpass');
        expect(fbHighcut.frequency.value).toBe(12_000);
        expect(fbHighcut.Q.value).toBeCloseTo(BUTTERWORTH_Q_DB, 10);

        expect(splitter.connectedTo).toContain(dry);
        expect(splitter.connectedTo).toContain(delay);
        expect(delay.connectedTo).toContain(fbLowcut);
        expect(fbLowcut.connectedTo).toContain(fbHighcut);
        expect(fbHighcut.connectedTo).toContain(feedback);
        expect(feedback.connectedTo).toContain(delay);
        expect(delay.connectedTo).toContain(wet);
        expect(dry.connectedTo).toContain(merger);
        expect(wet.connectedTo).toContain(merger);
    });

    it('keeps a quiet stereo impulse bounded and decaying at 0.95 feedback across fixed cutoff pairs', () => {
        const cutoffPairs = [
            { lowcut: 80, highcut: 12_000 },
            { lowcut: 1_000, highcut: 2_000 },
        ];

        for (const { lowcut, highcut } of cutoffPairs) {
            const stats = simulateDelayGraph({
                seconds: 24,
                initialParams: {
                    'delay-time': 250,
                    'delay-feedback': 0.95,
                    'delay-mix': 0.3,
                    'delay-lowcut': lowcut,
                    'delay-highcut': highcut,
                },
            });

            expect(stats.allFinite).toBe(true);
            expect(stats.globalPeakL).toBeLessThan(1);
            expect(stats.globalPeakR).toBeLessThan(1);
            expect(stats.firstSecondPeakL).toBeGreaterThan(0);
            expect(stats.firstSecondPeakR).toBeGreaterThan(0);
            expect(stats.lastSecondPeakL).toBeLessThan(stats.firstSecondPeakL * 0.01);
            expect(stats.lastSecondPeakR).toBeLessThan(stats.firstSecondPeakR * 0.01);
        }
    });

    it('stays bounded and decays at 0.95 feedback when cutoffs sweep smoothly or toggle every block', () => {
        const baseParams = {
            'delay-time': 250,
            'delay-feedback': 0.95,
            'delay-mix': 0.3,
            'delay-lowcut': 80,
            'delay-highcut': 12_000,
        };

        const sweepStats = simulateDelayGraph({
            seconds: 12,
            initialParams: baseParams,
            onBlock: (blockIndex, blockCount) => {
                const progress = blockIndex / Math.max(1, blockCount - 1);
                return {
                    'delay-lowcut': 80 + (1_800 - 80) * progress,
                    'delay-highcut': 12_000 - (12_000 - 1_500) * progress,
                };
            },
        });

        expect(sweepStats.allFinite).toBe(true);
        expect(sweepStats.globalPeakL).toBeLessThan(1);
        expect(sweepStats.globalPeakR).toBeLessThan(1);
        expect(sweepStats.firstSecondPeakL).toBeGreaterThan(0);
        expect(sweepStats.firstSecondPeakR).toBeGreaterThan(0);
        expect(sweepStats.lastSecondPeakL).toBeLessThan(sweepStats.firstSecondPeakL * 0.05);
        expect(sweepStats.lastSecondPeakR).toBeLessThan(sweepStats.firstSecondPeakR * 0.05);

        const toggleStats = simulateDelayGraph({
            seconds: 12,
            initialParams: baseParams,
            onBlock: (blockIndex) => {
                if (blockIndex % 2 === 1) {
                    return { 'delay-lowcut': 1_000, 'delay-highcut': 2_000 };
                }
                return { 'delay-lowcut': 80, 'delay-highcut': 12_000 };
            },
        });

        expect(toggleStats.allFinite).toBe(true);
        expect(toggleStats.globalPeakL).toBeLessThan(1);
        expect(toggleStats.globalPeakR).toBeLessThan(1);
        expect(toggleStats.firstSecondPeakL).toBeGreaterThan(0);
        expect(toggleStats.firstSecondPeakR).toBeGreaterThan(0);
        expect(toggleStats.lastSecondPeakL).toBeLessThan(toggleStats.firstSecondPeakL * 0.05);
        expect(toggleStats.lastSecondPeakR).toBeLessThan(toggleStats.firstSecondPeakR * 0.05);
    });
});
