// @vitest-environment node
import {
    type FaustDspFactory,
    type FaustDspMeta,
    type FaustPolyAudioWorkletProcessorOptions,
    FaustPolyDspGenerator,
} from '@grame/faustwasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    OFFLINE_FAUST_REGISTRAR,
    OFFLINE_FAUST_REGISTER,
    OFFLINE_FAUST_RUNTIME,
    type RegisterOfflineFaust,
} from '#/infra/audioWorklet/offlineFaustMessages';
import { isOfflineFaustNoteTarget } from '#/infra/audioWorklet/offlineFaustNoteTargets';
import { logger } from '#/infra/logger/appLogger';

import { createFaustNode } from '../../useCases/faustEngine/createFaustNode';
import { faustEngineState } from '../../useCases/faustEngine/faustEngineState';
import { registerFaustDSP } from '../../useCases/faustEngine/registerFaustDSP';

const vendor = vi.hoisted(() => ({
    constructed: vi.fn<(context: BaseAudioContext, options: FaustPolyAudioWorkletProcessorOptions) => void>(),
    loadSoundfiles: vi.fn(),
    source: 'export class FaustPolyDspGenerator {}',
    registrarPath: '/test/offline-faust-worklet.js',
}));

vi.mock('@grame/faustwasm', async () => {
    const runtime = await import('@grame/faustwasm/dist/esm/index.js');
    class VendorNode {
        onprocessorerror: (() => void) | null = () => {
            throw new Error('Stock processor error handler');
        };

        constructor(context: BaseAudioContext, options: { processorOptions: FaustPolyAudioWorkletProcessorOptions }) {
            vendor.constructed(context, options.processorOptions);
        }
    }
    return {
        ...runtime,
        FaustPolyAudioWorkletNode: VendorNode,
        SoundfileReader: { loadSoundfiles: vendor.loadSoundfiles },
    };
});

vi.mock('@grame/faustwasm/dist/esm/index.js?raw', () => ({ default: vendor.source }));
vi.mock('../../worklets/offlineFaustProcessor.ts?worker&url', () => ({ default: vendor.registrarPath }));

class RegistrarPort extends EventTarget {
    readonly request = Promise.withResolvers<RegisterOfflineFaust>();
    readonly postMessage = vi.fn((packet: RegisterOfflineFaust): void => {
        this.request.resolve(packet);
    });
    readonly start = vi.fn();
    readonly close = vi.fn();

    reply(data: { type: 'ready' } | { type: 'error'; message: string }): void {
        this.dispatchEvent(new MessageEvent('message', { data }));
    }
}

const assets = new Map<string, Blob>();

class OfflineContext {
    readonly context = this as unknown as OfflineAudioContext;
    readonly registrarCreated = vi.fn<(registrar: RegistrarNode) => void>();
    readonly scripts: Array<{ url: string; source: string }> = [];
    readonly addModule = vi.fn(async (url: string) => {
        const asset = assets.get(url);
        if (!asset) {
            throw new Error(`No blob source for ${url}`);
        }
        this.scripts.push({ url, source: await asset.text() });
    });
    readonly audioWorklet = { addModule: this.addModule };
}

class RegistrarNode extends EventTarget {
    readonly port = new RegistrarPort();

    constructor(
        context: OfflineContext,
        readonly name: string,
        readonly options: AudioWorkletNodeOptions
    ) {
        super();
        context.registrarCreated(this);
    }
}

const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
const wasmModule = new WebAssembly.Module(wasmBytes);
const vendorVoiceSamples = { 'voice.wav': { sampleRate: 48_000, audioBuffer: [Float32Array.of(0.125)] } };
const vendorEffectSamples = { 'effect.wav': { sampleRate: 44_100, audioBuffer: [Float32Array.of(-0.25)] } };

function dspFactory(name: string, directory: string, compileOptions: string): FaustDspFactory {
    return {
        code: wasmBytes,
        module: wasmModule,
        cfactory: 0,
        soundfiles: {},
        poly: true,
        shaKey: name,
        json: JSON.stringify({ name, compile_options: compileOptions, meta: [{ soundfiles: directory }], ui: [] }),
    };
}

function registerInstrument(name: string, withEffect = false) {
    const voice = dspFactory('Voice', 'https://voice.example.test/', withEffect ? '-double' : '-single');
    const effect = withEffect ? dspFactory('Effect', 'https://effect.example.test/', '-single') : null;
    const generator = new FaustPolyDspGenerator();
    generator.name = name;
    generator.voiceFactory = voice;
    generator.effectFactory = effect;
    generator.mixerModule = wasmModule;
    const entry = registerFaustDSP(name, 'process = 0, 0;', [], true);
    entry.generator = generator;
    entry.compiled = true;
    return { entry, generator, voice, effect };
}

async function waitForRegistrar(context: OfflineContext, index = 0) {
    const registrar = await vi.waitFor(() => {
        const created = context.registrarCreated.mock.calls[index]?.[0];
        if (!created) {
            throw new Error('Expected an offline Faust registrar');
        }
        return created;
    });
    const request = await registrar.port.request.promise;
    return { registrar, request };
}

describe('offline Faust device registration', () => {
    beforeEach(() => {
        assets.clear();
        vi.stubGlobal('location', { href: 'https://sourdaw.example.test/project' });
        vi.stubGlobal('OfflineAudioContext', OfflineContext);
        vi.stubGlobal('AudioWorkletNode', RegistrarNode);
        vi.spyOn(URL, 'createObjectURL').mockImplementation((asset) => {
            if (!(asset instanceof Blob)) {
                throw new TypeError('Expected a worklet module blob');
            }
            const url = `blob:offline-faust-test-${assets.size}`;
            assets.set(url, asset);
            return url;
        });
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
        vendor.constructed.mockClear();
        vendor.loadSoundfiles.mockReset().mockImplementation((metadata: FaustDspMeta) => {
            return Promise.resolve(metadata.name === 'Voice' ? vendorVoiceSamples : vendorEffectSamples);
        });
    });

    afterEach(() => {
        faustEngineState.modules.clear();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('stages registration before constructing nodes and reuses it for another instance in the same context', async () => {
        const { entry, voice, effect } = registerInstrument('With Effect', true);
        const context = new OfflineContext();
        const firstNode = createFaustNode(entry.id, context.context);
        const secondNode = createFaustNode(entry.id, context.context);
        const { registrar, request } = await waitForRegistrar(context);

        expect(registrar.name).toBe(OFFLINE_FAUST_REGISTRAR);
        expect(registrar.options).toEqual({ numberOfInputs: 0 });
        expect(request).toEqual({
            type: 'register-offline-faust',
            processorName: expect.any(String),
            dspName: 'With Effect',
            voiceFactory: { json: voice.json, module: wasmModule },
            effectFactory: { json: effect?.json, module: wasmModule },
        });
        expect(context.scripts).toHaveLength(1);
        expect(context.scripts[0]?.source).toContain(`https://sourdaw.example.test${vendor.registrarPath}`);
        expect(context.scripts[0]?.source).toContain(OFFLINE_FAUST_RUNTIME);
        await expect(assets.values().next().value?.text()).resolves.toBe(vendor.source);
        expect(vendor.constructed).not.toHaveBeenCalled();

        const descriptorReady = Promise.withResolvers<void>();
        const descriptorStarted = Promise.withResolvers<void>();
        context.addModule.mockImplementationOnce((url) => {
            expect(assets.has(url)).toBe(true);
            descriptorStarted.resolve();
            return descriptorReady.promise;
        });
        registrar.port.reply({ type: 'ready' });
        await descriptorStarted.promise;
        expect(vendor.constructed).not.toHaveBeenCalled();
        expect(registrar.port.close).toHaveBeenCalledTimes(1);
        const descriptorUrl = context.addModule.mock.calls[1]?.[0] ?? '';
        await expect(assets.get(descriptorUrl)?.text()).resolves.toBe(
            `globalThis[${JSON.stringify(OFFLINE_FAUST_REGISTER)}](${JSON.stringify(request.processorName)});`
        );
        descriptorReady.resolve();

        const [first, second] = await Promise.all([firstNode, secondNode]);
        expect(first).not.toBeNull();
        expect(second).not.toBe(first);
        expect(first && isOfflineFaustNoteTarget(first)).toBe(true);
        expect(second && isOfflineFaustNoteTarget(second)).toBe(true);
        expect(first).toHaveProperty('onprocessorerror', null);
        expect(context.registrarCreated).toHaveBeenCalledTimes(1);
        expect(context.addModule).toHaveBeenCalledTimes(2);
        expect(vendor.constructed).toHaveBeenCalledTimes(2);
        expect(vendor.constructed).toHaveBeenNthCalledWith(2, context.context, {
            name: request.processorName,
            voiceFactory: { ...voice, soundfiles: vendorVoiceSamples },
            effectFactory: { ...effect, soundfiles: vendorEffectSamples },
            mixerModule: wasmModule,
            voices: 8,
            sampleSize: 8,
        });
        expect(vendor.loadSoundfiles).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ name: 'Voice', meta: [{ soundfiles: 'https://voice.example.test/' }] }),
            voice.soundfiles,
            context.context
        );
        expect(vendor.loadSoundfiles).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ name: 'Effect', meta: [{ soundfiles: 'https://effect.example.test/' }] }),
            effect?.soundfiles,
            context.context
        );
        for (const url of assets.keys()) {
            expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
        }
    });

    it('registers independently in separate contexts and preserves the no-effect single-precision factory', async () => {
        const { entry, voice } = registerInstrument('Dry Rhodes');
        const first = new OfflineContext();
        const second = new OfflineContext();
        const firstNode = createFaustNode(entry.id, first.context);
        const secondNode = createFaustNode(entry.id, second.context);
        const firstRegistration = await waitForRegistrar(first);
        const secondRegistration = await waitForRegistrar(second);
        expect(firstRegistration.request.processorName).not.toBe(secondRegistration.request.processorName);
        expect(firstRegistration.request.effectFactory).toBeNull();
        expect(secondRegistration.request.effectFactory).toBeNull();
        secondRegistration.registrar.port.reply({ type: 'ready' });
        await expect(secondNode).resolves.not.toBeNull();
        expect(vendor.constructed).toHaveBeenCalledExactlyOnceWith(second.context, {
            name: secondRegistration.request.processorName,
            voiceFactory: { ...voice, soundfiles: vendorVoiceSamples },
            effectFactory: undefined,
            mixerModule: wasmModule,
            voices: 8,
            sampleSize: 4,
        });

        firstRegistration.registrar.port.reply({ type: 'ready' });
        await expect(firstNode).resolves.not.toBeNull();
        expect(first.addModule).toHaveBeenCalledTimes(2);
        expect(second.addModule).toHaveBeenCalledTimes(2);
        expect(vendor.loadSoundfiles).toHaveBeenCalledTimes(2);
    });

    it('retires both failed bootstrap URLs and retries bootstrap for the same context', async () => {
        const { entry } = registerInstrument('Retry Bootstrap');
        const context = new OfflineContext();
        context.addModule.mockRejectedValueOnce(new Error('AudioWorklet module refused'));

        await expect(createFaustNode(entry.id, context.context)).resolves.toBeNull();
        expect(context.registrarCreated).not.toHaveBeenCalled();
        expect(vendor.constructed).not.toHaveBeenCalled();
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
        for (const url of assets.keys()) {
            expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
        }

        const retry = createFaustNode(entry.id, context.context);
        const { registrar } = await waitForRegistrar(context);
        registrar.port.reply({ type: 'ready' });
        await expect(retry).resolves.not.toBeNull();
        expect(context.addModule).toHaveBeenCalledTimes(3);
    });

    it('does not construct a vendor node if the processor descriptor module rejects after registrar ready', async () => {
        const { entry } = registerInstrument('Rejected Processor Descriptor');
        const context = new OfflineContext();
        const attempt = createFaustNode(entry.id, context.context);
        const { registrar } = await waitForRegistrar(context);
        context.addModule.mockRejectedValueOnce(new Error('Processor descriptor module refused'));

        registrar.port.reply({ type: 'ready' });

        await expect(attempt).resolves.toBeNull();
        expect(context.addModule).toHaveBeenCalledTimes(2);
        expect(registrar.port.close).toHaveBeenCalledTimes(1);
        expect(vendor.loadSoundfiles).not.toHaveBeenCalled();
        expect(vendor.constructed).not.toHaveBeenCalled();
        for (const url of assets.keys()) {
            expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
        }
    });

    it('closes a refused registrar and creates a new registration without reloading the runtime', async () => {
        const { entry } = registerInstrument('Retry Registration');
        const context = new OfflineContext();
        const attempt = createFaustNode(entry.id, context.context);
        const rejected = await waitForRegistrar(context);
        rejected.registrar.port.reply({ type: 'error', message: 'processor name rejected' });

        await expect(attempt).resolves.toBeNull();
        expect(rejected.registrar.port.close).toHaveBeenCalledTimes(1);
        expect(context.addModule).toHaveBeenCalledTimes(1);
        expect(vendor.constructed).not.toHaveBeenCalled();

        const retry = createFaustNode(entry.id, context.context);
        const recovered = await waitForRegistrar(context, 1);
        expect(recovered.request.processorName).not.toBe(rejected.request.processorName);
        recovered.registrar.port.reply({ type: 'ready' });
        await expect(retry).resolves.not.toBeNull();
        expect(context.addModule).toHaveBeenCalledTimes(2);
        expect(recovered.registrar.port.close).toHaveBeenCalledTimes(1);
    });

    it('refuses a compiled registration that has lost its voice factory before loading the worklet', async () => {
        const { entry, generator } = registerInstrument('Missing Voice Factory');
        const context = new OfflineContext();
        generator.voiceFactory = null;

        await expect(createFaustNode(entry.id, context.context)).resolves.toBeNull();
        expect(context.addModule).not.toHaveBeenCalled();
        expect(vendor.constructed).not.toHaveBeenCalled();
    });

    it('still uses the native vendor creation retry for a live polyphonic context', async () => {
        const { entry, generator } = registerInstrument('Live Rhodes');
        const context = {} as BaseAudioContext;
        const createNode = vi
            .spyOn(generator, 'createNode')
            .mockRejectedValueOnce(new Error('already registered'))
            .mockResolvedValueOnce(null);

        await expect(createFaustNode(entry.id, context)).resolves.toBeNull();
        expect(createNode.mock.calls).toEqual([
            [context, 8],
            [context, 8],
        ]);
        expect(vendor.constructed).not.toHaveBeenCalled();
    });
});
