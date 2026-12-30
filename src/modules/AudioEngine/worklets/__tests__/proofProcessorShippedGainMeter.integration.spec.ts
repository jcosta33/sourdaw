import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createProofNode, type ProofMeterData } from '../../engine/ProofNode';
import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ProofProcessor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>();
    return {
        ...actual,
        ensureWorkletRegistered: () => Promise.resolve(),
        fetchWasmModule: () => Promise.resolve({ module: wasmModule, commit: () => {}, release: () => {} }),
    };
});

vi.mock('../proofProcessor.ts?worker&url', () => ({ default: 'proof-processor-url' }));

const SAMPLE_RATE = 48_000;
const QUANTUM = 128;
const SETTLE_BLOCKS = 256;
const MEASURE_BLOCKS = 4;
const LEFT_AMPLITUDE = 0.12;
const RIGHT_AMPLITUDE = 0.08;
const wasmModule = new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm')));

function send(processor: ProofProcessor, data: unknown): void {
    if (!processor.port.onmessage) {
        throw new Error('The production Proof processor has no message listener');
    }
    processor.port.onmessage({ data });
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('shipped Proof gain and metering', () => {
    it('reports the settled output gain change alongside the rendered stereo signal', async () => {
        const { registry } = installWorkletGlobals<ProofProcessor>();
        await import('../proofProcessor');
        const Processor = registry.get('proof-processor');
        if (!Processor) {
            throw new Error('The production Proof processor did not register');
        }

        const processor = new Processor({ processorOptions: { wasmModule } });
        class ConnectedWorkletNode {
            port = {
                onmessage: null as ((event: MessageEvent) => void) | null,
                postMessage: (data: unknown) => send(processor, data),
                close: () => {},
            };
            connect() {}
            disconnect() {}

            constructor() {
                processor.port.postMessage.mockImplementation((data: unknown) => {
                    this.port.onmessage?.(new MessageEvent('message', { data }));
                });
            }
        }

        vi.stubGlobal('AudioWorkletNode', ConnectedWorkletNode);
        vi.useFakeTimers();
        const context = { state: 'running', sampleRate: SAMPLE_RATE } as BaseAudioContext;
        const node = await createProofNode(context);
        const meters: ProofMeterData[] = [];
        node.onMeterData((meter) => meters.push(meter));

        try {
            vi.advanceTimersByTime(16);
            expect(meters).toHaveLength(0);
            expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready' }));

            let frame = 0;
            function renderPhase() {
                const inputEnergy = [0, 0];
                const outputEnergy = [0, 0];
                for (let block = 0; block < SETTLE_BLOCKS; block++) {
                    vi.stubGlobal('currentFrame', frame);
                    const input = makeChannels(2, QUANTUM, (channel, offset) => {
                        const amplitude = channel === 0 ? LEFT_AMPLITUDE : RIGHT_AMPLITUDE;
                        return amplitude * Math.sin((2 * Math.PI * 1_000 * (frame + offset)) / SAMPLE_RATE);
                    });
                    const output = makeChannels(2, QUANTUM);
                    if (!processor.process([input], [output])) {
                        throw new Error('The production Proof processor stopped');
                    }
                    if (block >= SETTLE_BLOCKS - MEASURE_BLOCKS) {
                        for (let channel = 0; channel < 2; channel++) {
                            for (let sample = 0; sample < QUANTUM; sample++) {
                                inputEnergy[channel]! += input[channel]![sample]! ** 2;
                                outputEnergy[channel]! += output[channel]![sample]! ** 2;
                            }
                        }
                    }
                    frame += QUANTUM;
                }
                vi.advanceTimersByTime(16);
                const meter = meters[meters.length - 1];
                if (!meter) {
                    throw new Error('The production Proof node did not deliver settled telemetry');
                }
                return { inputEnergy, outputEnergy, meter };
            }

            for (const parameter of [
                'eq_bypass',
                'dyneq_bypass',
                'dyn_bypass',
                'img_bypass',
                'exc_bypass',
                'lim_bypass',
            ]) {
                node.setParam(parameter, 1);
            }

            const baseline = renderPhase();
            node.setParam('output_gain', -6);
            const attenuated = renderPhase();

            for (let channel = 0; channel < 2; channel++) {
                expect(baseline.inputEnergy[channel]!).toBeGreaterThan(0);
                const baselineRatio = Math.sqrt(baseline.outputEnergy[channel]! / baseline.inputEnergy[channel]!);
                expect(baselineRatio).toBeGreaterThan(0.7);
                expect(baselineRatio).toBeLessThan(1.3);
                const gainDb = 10 * Math.log10(attenuated.outputEnergy[channel]! / baseline.outputEnergy[channel]!);
                expect(Math.abs(gainDb + 6)).toBeLessThan(0.25);
            }

            // At 1 kHz the BS.1770 K-weighting gain cancels the loudness offset.
            const expectedLufs = 10 * Math.log10((LEFT_AMPLITUDE ** 2 + RIGHT_AMPLITUDE ** 2) / 2);
            expect(Math.abs(baseline.meter.inputLufs - expectedLufs)).toBeLessThan(0.3);
            expect(Math.abs(baseline.meter.outputLufs - expectedLufs)).toBeLessThan(0.3);
            expect(Math.abs(attenuated.meter.inputLufs - baseline.meter.inputLufs)).toBeLessThan(0.1);
            const meterGainChange =
                attenuated.meter.outputLufs -
                attenuated.meter.inputLufs -
                (baseline.meter.outputLufs - baseline.meter.inputLufs);
            expect(Math.abs(meterGainChange + 6)).toBeLessThan(0.4);
            expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        } finally {
            node.destroy();
        }
    }, 30_000);
});
