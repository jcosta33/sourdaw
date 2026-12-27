// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    OFFLINE_FAUST_REGISTRAR,
    OFFLINE_FAUST_REGISTER,
    OFFLINE_FAUST_RUNTIME,
} from '#/infra/audioWorklet/offlineFaustMessages';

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

    process(_inputs: Float32Array[][], _outputs: Float32Array[][], _parameters: Record<string, Float32Array>): boolean {
        return false;
    }
}

class VendorProcessor extends Processor {
    readonly calls: unknown[][] = [];

    keyOn(channel: number, pitch: number, velocity: number): void {
        this.calls.push(['on', currentFrame, channel, pitch, velocity]);
    }

    keyOff(channel: number, pitch: number, velocity: number): void {
        this.calls.push(['off', currentFrame, channel, pitch, velocity]);
    }

    override process(
        inputs: Float32Array[][],
        outputs: Float32Array[][],
        parameters: Record<string, Float32Array>
    ): boolean {
        this.calls.push(['render', currentFrame, inputs, outputs, parameters]);
        return true;
    }
}

const createVendorProcessor = vi.fn();
class VendorGenerator {
    readonly createAudioWorkletProcessor = createVendorProcessor;
}

type ProcessorClass = new (...args: unknown[]) => Processor;
const registrations = new Map<string, ProcessorClass>();
const voiceFactory = {
    json: JSON.stringify({ name: 'Voice' }),
    module: new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
};
const effectFactory = { ...voiceFactory, json: JSON.stringify({ name: 'Effect' }) };
const strike = { type: 'keyOn', frame: 0, channel: 5, pitch: 69, velocity: 127 } as const;
const release = { type: 'keyOff', frame: 128, channel: 5, pitch: 69, velocity: 0 } as const;

function instantiate(name: string): Processor {
    const constructor = registrations.get(name);
    if (!constructor) {
        throw new Error(`Missing worklet registration for ${name}`);
    }
    return new constructor({ processorOptions: { voiceFactory } });
}

function installPreparedProcessor(name: string): void {
    const install: unknown = Reflect.get(globalThis, OFFLINE_FAUST_REGISTER);
    if (typeof install !== 'function') {
        throw new TypeError('Expected the worklet registration callback');
    }
    install(name);
}

function registration(name: string) {
    return {
        type: 'register-offline-faust',
        processorName: name,
        dspName: 'Rhodes',
        voiceFactory,
        effectFactory: null,
    };
}

async function createProcessor(name: string): Promise<VendorProcessor> {
    const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
    registrar.port.receive(registration(name));
    await expect(registrar.port.reply.promise).resolves.toEqual({ type: 'ready' });
    installPreparedProcessor(name);
    const processor = instantiate(name);
    if (!(processor instanceof VendorProcessor)) {
        throw new TypeError('Expected the Faust wrapper to construct the vendor processor');
    }
    return processor;
}

describe('offline Faust worklet registration and note admission', () => {
    beforeAll(async () => {
        vi.stubGlobal('AudioWorkletProcessor', Processor);
        vi.stubGlobal('registerProcessor', (name: string, constructor: ProcessorClass) => {
            registrations.set(name, constructor);
        });
        vi.stubGlobal(OFFLINE_FAUST_REGISTER, undefined);
        await import('../offlineFaustProcessor');
    });

    beforeEach(() => {
        vi.stubGlobal('currentFrame', 0);
        vi.stubGlobal(OFFLINE_FAUST_RUNTIME, VendorGenerator);
        createVendorProcessor.mockReset().mockResolvedValue(VendorProcessor);
    });

    afterAll(() => vi.unstubAllGlobals());

    it('prepares a voice and effect once before publishing the processor registration', async () => {
        const name = 'rhodes-with-effect';
        const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
        registrar.port.receive(null);
        registrar.port.receive({ type: 'unrelated' });
        expect(registrar.port.postMessage).not.toHaveBeenCalled();

        registrar.port.receive({ ...registration(name), effectFactory });
        await expect(registrar.port.reply.promise).resolves.toEqual({ type: 'ready' });
        expect(createVendorProcessor).toHaveBeenCalledExactlyOnceWith(
            'Rhodes',
            voiceFactory,
            effectFactory,
            `${name}-base`
        );
        expect(registrations.has(name)).toBe(false);
        expect(registrar.process([], [], {})).toBe(false);

        installPreparedProcessor(name);
        expect(instantiate(name)).toBeInstanceOf(VendorProcessor);
        expect(() => installPreparedProcessor(name)).toThrow('Faust offline processor registration was not prepared');
    });

    it.each([
        { fields: { dspName: null }, reason: 'Invalid Faust offline processor registration' },
        { fields: { voiceFactory: { json: '{}', module: null } }, reason: 'Invalid Faust offline processor factory' },
    ])('refuses invalid registration data with $reason', async ({ fields, reason }) => {
        const name = 'invalid-registration';
        const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
        registrar.port.receive({ ...registration(name), ...fields });

        await expect(registrar.port.reply.promise).resolves.toEqual({
            type: 'error',
            message: `TypeError: ${reason}`,
        });
        expect(createVendorProcessor).not.toHaveBeenCalled();
        expect(() => installPreparedProcessor(name)).toThrow('Faust offline processor registration was not prepared');
    });

    it('rejects preparation if the registrar module did not install the vendor runtime', async () => {
        vi.stubGlobal(OFFLINE_FAUST_RUNTIME, undefined);
        const registrar = instantiate(OFFLINE_FAUST_REGISTRAR);
        registrar.port.receive(registration('missing-runtime'));

        await expect(registrar.port.reply.promise).resolves.toEqual({
            type: 'error',
            message: 'Error: Faust offline worklet runtime is missing',
        });
        expect(createVendorProcessor).not.toHaveBeenCalled();
    });

    it('acknowledges before processing and applies each note ahead of its vendor quantum in plan order', async () => {
        const processor = await createProcessor('ordered-notes');
        const secondStrike = { type: 'keyOn', frame: 128, channel: 7, pitch: 72, velocity: 100 };
        const secondRelease = { type: 'keyOff', frame: 256, channel: 7, pitch: 72, velocity: 0 };
        processor.port.receive({ type: 'setPlotHandler', data: true });
        expect(processor.port.postMessage).not.toHaveBeenCalled();
        processor.port.receive({
            type: 'admit-offline-faust-notes',
            renderFrames: 513,
            notes: [strike, release, secondStrike, secondRelease],
        });

        await expect(processor.port.reply.promise).resolves.toEqual({ type: 'ready' });
        expect(processor.calls).toEqual([]);
        processor.port.receive({ type: 'admit-offline-faust-notes', renderFrames: 513, notes: [] });
        const inputs: Float32Array[][] = [];
        const outputs = [[new Float32Array(128)]];
        const parameters = { brightness: Float32Array.of(0.5) };
        for (const frame of [0, 128, 256, 384, 512]) {
            vi.stubGlobal('currentFrame', frame);
            expect(processor.process(inputs, outputs, parameters)).toBe(true);
        }

        expect(processor.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        expect(processor.calls).toEqual([
            ['on', 0, 5, 69, 127],
            ['render', 0, inputs, outputs, parameters],
            ['off', 128, 5, 69, 0],
            ['on', 128, 7, 72, 100],
            ['render', 128, inputs, outputs, parameters],
            ['off', 256, 7, 72, 0],
            ['render', 256, inputs, outputs, parameters],
            ['render', 384, inputs, outputs, parameters],
            ['render', 512, inputs, outputs, parameters],
        ]);
    });

    it.each([
        {
            name: 'invalid render length',
            renderFrames: 0,
            notes: [strike],
            message: 'Invalid Faust offline render length',
        },
        { name: 'non-array notes', renderFrames: 512, notes: {}, message: 'Invalid Faust offline note plan' },
        {
            name: 'unknown event kind',
            renderFrames: 512,
            notes: [{ ...strike, type: 'param' }],
            message: 'Invalid Faust offline note plan',
        },
        {
            name: 'off-quantum event',
            renderFrames: 512,
            notes: [{ ...strike, frame: 137 }],
            message: 'Invalid Faust offline note plan',
        },
        {
            name: 'descending frames',
            renderFrames: 512,
            notes: [release, strike],
            message: 'Invalid Faust offline note plan',
        },
        {
            name: 'event at render end',
            renderFrames: 128,
            notes: [release],
            message: 'Invalid Faust offline note plan',
        },
    ])('refuses $name without applying any event', async ({ name, renderFrames, notes, message }) => {
        const processor = await createProcessor(name);
        processor.port.receive({ type: 'admit-offline-faust-notes', renderFrames, notes });

        await expect(processor.port.reply.promise).resolves.toEqual({
            type: 'error',
            message: `TypeError: ${message}`,
        });
        processor.process([], [], {});
        expect(processor.calls).toEqual([['render', 0, [], [], {}]]);
    });

    it('refuses a plan submitted after the processor has already rendered a block', async () => {
        const processor = await createProcessor('late-plan');
        processor.process([], [], {});
        processor.port.receive({ type: 'admit-offline-faust-notes', renderFrames: 512, notes: [strike] });

        await expect(processor.port.reply.promise).resolves.toEqual({
            type: 'error',
            message: 'Error: Faust offline notes arrived after rendering started',
        });
        expect(processor.calls).toEqual([['render', 0, [], [], {}]]);
    });

    it('applies the next quantum notes when currentFrame repeats the previous quantum', async () => {
        const processor = await createProcessor('stale-current-frame');
        processor.port.receive({ type: 'admit-offline-faust-notes', renderFrames: 512, notes: [strike, release] });
        await expect(processor.port.reply.promise).resolves.toEqual({ type: 'ready' });

        for (const frame of [0, 0, 256]) {
            vi.stubGlobal('currentFrame', frame);
            expect(processor.process([], [], {})).toBe(true);
        }

        expect(processor.calls).toEqual([
            ['on', 0, 5, 69, 127],
            ['render', 0, [], [], {}],
            ['off', 0, 5, 69, 0],
            ['render', 0, [], [], {}],
            ['render', 256, [], [], {}],
        ]);
    });

    it('throws before rendering if the worklet skipped a planned quantum', async () => {
        const processor = await createProcessor('missed-quantum');
        processor.port.receive({ type: 'admit-offline-faust-notes', renderFrames: 512, notes: [strike] });
        await expect(processor.port.reply.promise).resolves.toEqual({ type: 'ready' });

        vi.stubGlobal('currentFrame', 128);
        expect(() => processor.process([], [], {})).toThrow('Faust offline processor missed a note quantum');
        expect(processor.calls).toEqual([]);
    });
});
