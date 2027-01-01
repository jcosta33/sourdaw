// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    OFFLINE_FAUST_MONO_RUNTIME,
    OFFLINE_FAUST_REGISTRAR,
    OFFLINE_FAUST_REGISTER,
} from '#/infra/audioWorklet/offlineFaustMessages';

const TAIL_MARKER = 0.375;
const DEFAULT_BLOCK = 128;

class ProcessorPort extends EventTarget {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    readonly reply = Promise.withResolvers<unknown>();
    readonly postMessage = vi.fn((data: unknown) => {
        this.reply.resolve(data);
    });

    receive(data: unknown): void {
        const message = new MessageEvent<unknown>('message', { data });
        this.onmessage?.(message);
        this.dispatchEvent(message);
    }
}

class Processor {
    readonly port = new ProcessorPort();

    constructor(_options?: AudioWorkletNodeOptions) {}

    process(_inputs: Float32Array[][], _outputs: Float32Array[][], _parameters: Record<string, Float32Array>): boolean {
        return false;
    }
}

/**
 * Mirrors vendor FaustMonoWebAudioDsp.compute: an empty first input channel makes
 * it return true without running the DSP or writing any output samples.
 */
class VendorMonoProcessor extends Processor {
    readonly renderCalls: Array<{ inputs: Float32Array[][]; outputs: Float32Array[][] }> = [];

    override process(
        inputs: Float32Array[][],
        outputs: Float32Array[][],
        _parameters: Record<string, Float32Array>
    ): boolean {
        this.renderCalls.push({ inputs, outputs });
        const bus = inputs[0];
        if (!bus || !bus[0] || bus[0].length === 0) {
            return true;
        }
        const outBus = outputs[0] ?? [];
        for (const channel of outBus) {
            channel.fill(TAIL_MARKER);
        }
        return true;
    }
}

const createMonoVendorProcessor = vi.fn();
class MonoGenerator {
    readonly createAudioWorkletProcessor = createMonoVendorProcessor;
}

type ProcessorClass = new (...args: unknown[]) => Processor;
const registrations = new Map<string, ProcessorClass>();
const wasmModule = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
const monoFactory = {
    json: JSON.stringify({ name: 'ZitaRev1', inputs: 2, outputs: 2, compile_options: '-single' }),
    module: wasmModule,
};

function instantiate(name: string): Processor {
    const constructor = registrations.get(name);
    if (!constructor) {
        throw new Error(`Missing worklet registration for ${name}`);
    }
    return new constructor({ processorOptions: { name, factory: monoFactory, sampleSize: 4 } });
}

function installPreparedProcessor(name: string): void {
    const install: unknown = Reflect.get(globalThis, OFFLINE_FAUST_REGISTER);
    if (typeof install !== 'function') {
        throw new TypeError('Expected the worklet registration callback');
    }
    install(name);
}

function monoRequest(name: string, json: string = monoFactory.json): Record<string, unknown> {
    return {
        type: 'register-offline-faust-mono',
        processorName: name,
        dspName: 'zita_rev1_stereo',
        factory: { ...monoFactory, json },
    };
}

async function createMonoEffect(name: string, json?: string): Promise<VendorMonoProcessor> {
    const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
    registrar.port.receive(monoRequest(name, json));
    await expect(registrar.port.reply.promise).resolves.toEqual({ type: 'ready' });
    installPreparedProcessor(name);
    const processor = instantiate(name);
    if (!(processor instanceof VendorMonoProcessor)) {
        throw new TypeError('Expected the mono wrapper to subclass the vendor mono processor');
    }
    return processor;
}

function createOutputs(): Float32Array[][] {
    return [[new Float32Array(DEFAULT_BLOCK), new Float32Array(DEFAULT_BLOCK)]];
}

function sumAbsolute(outputs: Float32Array[][]): number {
    let total = 0;
    for (const bus of outputs) {
        for (const channel of bus) {
            for (const sample of channel) {
                total += Math.abs(sample);
            }
        }
    }
    return total;
}

function expectStereoSilence(bus: Float32Array[]): void {
    expect(bus).toHaveLength(2);
    for (const channel of bus) {
        expect(channel).toHaveLength(DEFAULT_BLOCK);
        expect(channel.every((sample) => sample === 0)).toBe(true);
    }
}

describe('offline Faust mono effect worklet', () => {
    beforeAll(async () => {
        vi.stubGlobal('AudioWorkletProcessor', Processor);
        vi.stubGlobal('registerProcessor', (name: string, constructor: ProcessorClass) => {
            registrations.set(name, constructor);
        });
        await import('../offlineFaustProcessor');
    });

    beforeEach(() => {
        vi.stubGlobal(OFFLINE_FAUST_MONO_RUNTIME, MonoGenerator);
        createMonoVendorProcessor.mockReset().mockResolvedValue(VendorMonoProcessor);
    });

    afterAll(() => vi.unstubAllGlobals());

    it('reproduces the vendor early-return that outputs exact zeros on empty buses', () => {
        const vendor = new VendorMonoProcessor();
        const afterEmptyBus = createOutputs();
        const afterMissingBus = createOutputs();

        expect(vendor.process([[]], afterEmptyBus, {})).toBe(true);
        expect(vendor.process([], afterMissingBus, {})).toBe(true);
        expect(sumAbsolute(afterEmptyBus)).toBe(0);
        expect(sumAbsolute(afterMissingBus)).toBe(0);
    });

    it('passes full-channel stereo silence on [[]] and [] buses so the reverb tail keeps ringing', async () => {
        const processor = await createMonoEffect('mono-empty-bus');
        const firstOutputs = createOutputs();
        const secondOutputs = createOutputs();

        expect(processor.process([[]], firstOutputs, {})).toBe(true);
        expect(processor.process([], secondOutputs, {})).toBe(true);
        expect(sumAbsolute(firstOutputs)).toBeGreaterThan(0);
        expect(sumAbsolute(secondOutputs)).toBeGreaterThan(0);

        expect(processor.renderCalls).toHaveLength(2);
        for (const call of processor.renderCalls) {
            expect(call.inputs).toHaveLength(1);
            const bus = call.inputs[0];
            if (!bus) {
                throw new Error('Expected the silent input bus to be forwarded to vendor');
            }
            expectStereoSilence(bus);
        }
    });

    it('reuses one preallocated silent bus across silent blocks and never dirties it', async () => {
        const processor = await createMonoEffect('mono-preallocated-silence');
        const liveInputs: Float32Array[][] = [
            [new Float32Array(DEFAULT_BLOCK).fill(0.5), new Float32Array(DEFAULT_BLOCK).fill(-0.25)],
        ];

        processor.process([[]], createOutputs(), {});
        processor.process(liveInputs, createOutputs(), {});
        processor.process([], createOutputs(), {});
        processor.process([[]], createOutputs(), {});

        const silentRef = processor.renderCalls[0]?.inputs;
        if (!silentRef) {
            throw new Error('Expected an initial silent render call');
        }
        expect(processor.renderCalls[2]?.inputs).toBe(silentRef);
        expect(processor.renderCalls[3]?.inputs).toBe(silentRef);
        expect(processor.renderCalls[1]?.inputs).toBe(liveInputs);
        const silentBus = silentRef[0];
        if (!silentBus) {
            throw new Error('Expected a preallocated silent bus');
        }
        expectStereoSilence(silentBus);
    });

    it('passes a real 128-frame stereo input straight through by reference', async () => {
        const processor = await createMonoEffect('mono-passthrough');
        const liveInputs: Float32Array[][] = [
            [new Float32Array(DEFAULT_BLOCK).fill(0.2), new Float32Array(DEFAULT_BLOCK).fill(-0.7)],
        ];
        const outputs = createOutputs();

        expect(processor.process(liveInputs, outputs, { decay: Float32Array.of(15) })).toBe(true);
        expect(processor.renderCalls[0]?.inputs).toBe(liveInputs);
        expect(sumAbsolute(outputs)).toBeGreaterThan(0);
    });

    it('falls back to two silent channels when metadata inputs count is not a positive integer', async () => {
        for (const inputsCount of [0, -1, 2.5, '2', null]) {
            const name = `mono-bad-inputs-${String(inputsCount)}`;
            const processor = await createMonoEffect(name, JSON.stringify({ name: 'Effect', inputs: inputsCount }));
            expect(processor.process([[]], createOutputs(), {})).toBe(true);
            expect(processor.renderCalls).toHaveLength(1);

            const received = processor.renderCalls[0]?.inputs[0];
            if (!received) {
                throw new Error('Expected vendor to receive a silent bus');
            }
            expectStereoSilence(received);
        }
    });

    it.each([
        { fields: { dspName: null }, reason: 'Invalid Faust offline mono processor registration' },
        { fields: { factory: { json: 42, module: wasmModule } }, reason: 'Invalid Faust offline processor factory' },
        { fields: { factory: { json: '{}', module: null } }, reason: 'Invalid Faust offline processor factory' },
        { fields: { factory: null }, reason: 'Invalid Faust offline processor factory' },
    ])('refuses malformed mono registration with $reason', async ({ fields, reason }) => {
        const name = 'mono-invalid-registration';
        const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
        registrar.port.receive({ ...monoRequest(name), ...fields });

        await expect(registrar.port.reply.promise).resolves.toEqual({
            type: 'error',
            message: `TypeError: ${reason}`,
        });
        expect(createMonoVendorProcessor).not.toHaveBeenCalled();
        expect(() => installPreparedProcessor(name)).toThrow('Faust offline processor registration was not prepared');
    });

    it('posts an error when the mono generator runtime was never installed on the worklet scope', async () => {
        vi.stubGlobal(OFFLINE_FAUST_MONO_RUNTIME, undefined);
        const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
        registrar.port.receive(monoRequest('mono-missing-runtime'));

        await expect(registrar.port.reply.promise).resolves.toEqual({
            type: 'error',
            message: 'Error: Faust offline mono worklet runtime is missing',
        });
        expect(createMonoVendorProcessor).not.toHaveBeenCalled();
        expect(() => installPreparedProcessor('mono-missing-runtime')).toThrow(
            'Faust offline processor registration was not prepared'
        );
    });

    it('ignores non-record and unrelated registrar messages', () => {
        const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
        registrar.port.receive(null);
        registrar.port.receive({ type: 'unrelated-mono' });

        expect(registrar.port.postMessage).not.toHaveBeenCalled();
        expect(createMonoVendorProcessor).not.toHaveBeenCalled();
    });
});
