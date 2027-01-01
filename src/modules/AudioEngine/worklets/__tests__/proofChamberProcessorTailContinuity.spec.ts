import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ProofChamberProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const FRAMES = 128;
const SAMPLE_RATE = 44_100;
const BPM = 98.09;
const BEATS_PER_BAR = 3;
const BARS = 4;
const BAR_SECONDS = (60 / BPM) * BEATS_PER_BAR;
const RANGE_SECONDS = BAR_SECONDS * BARS;
const RANGE_QUANTA = Math.ceil((RANGE_SECONDS * SAMPLE_RATE) / FRAMES);
const HIT_QUANTA = 3;
const TAIL_SETTLE_QUANTA = Math.ceil((0.1 * SAMPLE_RATE) / FRAMES);
const DECAY_FOR_1_8_SECONDS = Math.log(18) / Math.log(300);
const SAMPLE_WINDOW_QUANTA = Math.max(1, Math.floor((0.1 * SAMPLE_RATE) / FRAMES));
const wasmModule = new WebAssembly.Module(
    readFileSync(resolve(process.cwd(), 'public/wasm/proof-chamber/proof_chamber_bg.wasm'))
);

function hitQuanta(): number[] {
    return Array.from({ length: BARS }, (_, index) => Math.round((index * BAR_SECONDS * SAMPLE_RATE) / FRAMES));
}

function makeHitBlocks(): Map<number, number> {
    const active = new Map<number, number>();
    for (const quantum of hitQuanta()) {
        for (let offset = 0; offset < HIT_QUANTA; offset++) {
            active.set(quantum + offset, offset);
        }
    }
    return active;
}

function makeHitChannels(blockOffset: number): Float32Array[] {
    return makeChannels(2, FRAMES, (channel, frame) => {
        const elapsedSeconds = (blockOffset * FRAMES + frame) / SAMPLE_RATE;
        const phase = 2 * Math.PI * (62 + channel * 0.7) * elapsedSeconds;
        return Math.sin(phase) * Math.exp(-elapsedSeconds / 0.035) * 0.7;
    });
}

function blockRms(channels: Float32Array[]): number {
    let energy = 0;
    let sampleCount = 0;
    for (const channel of channels) {
        for (const sample of channel) {
            energy += sample * sample;
            sampleCount++;
        }
    }
    return Math.sqrt(energy / sampleCount);
}

function mean(values: readonly number[]): number {
    return values.reduce((total, value) => total + value, 0) / values.length;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe.each([0, 500])('shipped ProofChamberProcessor tail continuity at %d ms pre-delay', (predelayMs) => {
    it('decays through every zero-channel gap inside four bars without an extra tail', async () => {
        const { registry } = installWorkletGlobals<ProofChamberProcessorLike>();
        vi.stubGlobal('sampleRate', SAMPLE_RATE);
        await import('../proofChamberProcessor');
        const Processor = registry.get('proof-chamber-processor');
        if (!Processor) {
            throw new TypeError('Expected proof-chamber-processor registration');
        }

        const processor = new Processor({ processorOptions: { wasmModule } });
        processor.port.onmessage?.({ data: { type: 'init' } });
        processor.port.onmessage?.({ data: { type: 'param', name: 'algorithm', value: 1 } });
        processor.port.onmessage?.({ data: { type: 'param', name: 'mix', value: 1 } });
        processor.port.onmessage?.({ data: { type: 'param', name: 'decay', value: DECAY_FOR_1_8_SECONDS } });
        processor.port.onmessage?.({ data: { type: 'param', name: 'size', value: 0.64 } });
        processor.port.onmessage?.({ data: { type: 'param', name: 'width', value: 0.83 } });
        processor.port.onmessage?.({ data: { type: 'param', name: 'predelay', value: predelayMs } });

        const hits = hitQuanta();
        const active = makeHitBlocks();
        const rmsByQuantum: number[] = [];
        const returnedFalse: number[] = [];
        for (let quantum = 0; quantum < RANGE_QUANTA; quantum++) {
            const hitBlockOffset = active.get(quantum);
            const inputChannels = hitBlockOffset === undefined ? [] : makeHitChannels(hitBlockOffset);
            const output = makeChannels(2, FRAMES);
            if (!processor.process([inputChannels], [output])) {
                returnedFalse.push(quantum);
            }
            rmsByQuantum.push(blockRms(output));
        }

        const predelayQuanta =
            Math.ceil(((predelayMs / 1000) * SAMPLE_RATE) / FRAMES) + HIT_QUANTA + TAIL_SETTLE_QUANTA + 2;
        const silentGapQuanta: number[] = [];
        const gaps: number[][] = [];
        for (let index = 0; index < hits.length; index++) {
            const gapStart = hits[index]! + predelayQuanta;
            const gapEnd = (hits[index + 1] ?? RANGE_QUANTA) - 1;
            const gap = rmsByQuantum.slice(gapStart, gapEnd + 1);
            gaps.push(gap);
            for (let offset = 0; offset < gap.length; offset++) {
                if (gap[offset] === 0) {
                    silentGapQuanta.push(gapStart + offset);
                }
            }
        }

        expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready' }));
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        expect(returnedFalse).toEqual([]);
        expect(silentGapQuanta).toEqual([]);
        for (const gap of gaps) {
            expect(gap.length).toBeGreaterThan(SAMPLE_WINDOW_QUANTA * 2);
            expect(mean(gap.slice(-SAMPLE_WINDOW_QUANTA))).toBeLessThan(mean(gap.slice(0, SAMPLE_WINDOW_QUANTA)));
        }
        expect(rmsByQuantum[RANGE_QUANTA - 1]).toBeGreaterThan(0);
    });
});
