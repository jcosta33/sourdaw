import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSettledTelemetryReader, PROOF_IDX, telemetryAllocator } from '../../engine/telemetryAllocator';
import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ProofProcessor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const SAMPLE_RATE = 48_000;
const QUANTUM = 128;
const SETTLE_BLOCKS = 256;
const MEASURE_BLOCKS = 4;
const wasmModule = new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm')));

function send(processor: ProofProcessor, data: unknown): void {
    if (!processor.port.onmessage) {
        throw new Error('The production Proof processor has no message listener');
    }
    processor.port.onmessage({ data });
}

afterEach(() => {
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
        const slot = telemetryAllocator.allocateSlot();
        if (!slot) {
            throw new Error('No Proof telemetry slot available');
        }

        try {
            const readMeter = createSettledTelemetryReader({
                slot,
                project: (view) => ({
                    input: view[PROOF_IDX.inputLufs]!,
                    output: view[PROOF_IDX.outputLufs]!,
                }),
            });
            expect(readMeter()).toBeNull();
            send(processor, { type: 'init' });
            expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready' }));
            send(processor, { type: 'init-sab', sab: slot.sab, byteOffset: slot.byteOffset });

            let frame = 0;
            function renderPhase() {
                const inputEnergy = [0, 0];
                const outputEnergy = [0, 0];
                for (let block = 0; block < SETTLE_BLOCKS; block++) {
                    vi.stubGlobal('currentFrame', frame);
                    const input = makeChannels(2, QUANTUM, (channel, offset) => {
                        const frequency = channel === 0 ? 750 : 1500;
                        const amplitude = channel === 0 ? 0.12 : 0.08;
                        return amplitude * Math.sin((2 * Math.PI * frequency * (frame + offset)) / SAMPLE_RATE);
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
                const meter = readMeter();
                if (!meter) {
                    throw new Error('The production Proof processor did not publish settled telemetry');
                }
                return { inputEnergy, outputEnergy, meter };
            }

            const baseline = renderPhase();
            send(processor, { type: 'param', name: 'output_gain', value: -6 });
            const attenuated = renderPhase();

            for (let channel = 0; channel < 2; channel++) {
                expect(baseline.inputEnergy[channel]!).toBeGreaterThan(0);
                const baselineRatio = Math.sqrt(baseline.outputEnergy[channel]! / baseline.inputEnergy[channel]!);
                expect(baselineRatio).toBeGreaterThan(0.7);
                expect(baselineRatio).toBeLessThan(1.3);
                const gainDb = 10 * Math.log10(attenuated.outputEnergy[channel]! / baseline.outputEnergy[channel]!);
                expect(Math.abs(gainDb + 6)).toBeLessThan(0.25);
            }

            expect(baseline.meter.input).toBeGreaterThan(-60);
            expect(baseline.meter.output).toBeGreaterThan(-60);
            expect(Math.abs(attenuated.meter.input - baseline.meter.input)).toBeLessThan(0.1);
            const meterGainChange =
                attenuated.meter.output - attenuated.meter.input - (baseline.meter.output - baseline.meter.input);
            expect(Math.abs(meterGainChange + 6)).toBeLessThan(0.4);
            expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        } finally {
            telemetryAllocator.releaseSlot(slot.byteOffset);
        }
    }, 30_000);
});
