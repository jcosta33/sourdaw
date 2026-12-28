// @vitest-environment node
import { type FaustDspFactory, FaustMonoAudioWorkletNode, FaustMonoDspGenerator } from '@grame/faustwasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OFFLINE_FAUST_REGISTER } from '#/infra/audioWorklet/offlineFaustMessages';
import { isOfflineFaustNoteTarget } from '#/infra/audioWorklet/offlineFaustNoteTargets';

import { createOfflineFaustEffectNode } from '../createOfflineFaustEffectNode';

const mocks = vi.hoisted(() => {
    const monoNodeConstructed = vi.fn();
    class MonoEffectNode {
        constructor(
            readonly context: BaseAudioContext,
            readonly options: unknown
        ) {
            monoNodeConstructed(context, options);
        }
    }
    return {
        createRegistrar: vi.fn(),
        requestReady: vi.fn(),
        loadSoundfiles: vi.fn(),
        monoNodeConstructed,
        MonoEffectNode,
    };
});

vi.mock('../../../engine/createOfflineFaustRegistrar', () => ({
    createOfflineFaustRegistrar: mocks.createRegistrar,
}));
vi.mock('#/infra/audioWorklet/requestWorkletReady', () => ({
    requestWorkletReady: mocks.requestReady,
}));
vi.mock('@grame/faustwasm', async () => {
    const runtime = await import('@grame/faustwasm/dist/esm/index.js');
    return {
        ...runtime,
        FaustMonoAudioWorkletNode: mocks.MonoEffectNode,
        SoundfileReader: { loadSoundfiles: mocks.loadSoundfiles },
    };
});

const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
const wasmModule = new WebAssembly.Module(wasmBytes);
const loadedSoundfiles = { 'impulse.wav': { sampleRate: 48_000, audioBuffer: [Float32Array.of(0.5)] } };
const assets = new Map<string, Blob>();
const createdRegistrars: Array<{ port: { close: ReturnType<typeof vi.fn> } }> = [];

class OfflineContext {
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

function makeOfflineContext(): { raw: OfflineContext; context: OfflineAudioContext } {
    const raw = new OfflineContext();
    const context: OfflineAudioContext = Object.assign(Object.create(Object.prototype), raw);
    return { raw, context };
}

function makeFactory(compileOptions: string): FaustDspFactory {
    return {
        code: wasmBytes,
        module: wasmModule,
        cfactory: 0,
        soundfiles: {},
        poly: false,
        shaKey: `sha-${compileOptions}`,
        json: JSON.stringify({
            name: 'ZitaRev1',
            filename: 'zita.cpp',
            compile_options: compileOptions,
            include_pathnames: [],
            inputs: 2,
            outputs: 2,
            size: 2048,
            version: '0.20.2',
            library_list: [],
            meta: [],
            ui: [],
        }),
    };
}

function makeMonoGenerator(compileOptions = '-single'): FaustMonoDspGenerator {
    const generator = new FaustMonoDspGenerator();
    generator.name = 'zita_rev1_stereo';
    generator.factory = makeFactory(compileOptions);
    return generator;
}

function readRequest(index: number): { processorName: string; dspName: string; type: string } {
    const packet: unknown = mocks.requestReady.mock.calls[index]?.[1];
    if (
        typeof packet !== 'object' ||
        packet === null ||
        !('processorName' in packet) ||
        typeof packet.processorName !== 'string' ||
        !('dspName' in packet) ||
        typeof packet.dspName !== 'string' ||
        !('type' in packet) ||
        typeof packet.type !== 'string'
    ) {
        throw new Error(`Expected a mono registration request at index ${index}`);
    }
    return { processorName: packet.processorName, dspName: packet.dspName, type: packet.type };
}

describe('createOfflineFaustEffectNode', () => {
    beforeEach(() => {
        assets.clear();
        createdRegistrars.length = 0;
        mocks.createRegistrar.mockReset().mockImplementation(async () => {
            const registrar = { port: { close: vi.fn() } };
            createdRegistrars.push(registrar);
            return registrar;
        });
        mocks.requestReady.mockReset().mockResolvedValue(undefined);
        mocks.loadSoundfiles.mockReset().mockResolvedValue(loadedSoundfiles);
        mocks.monoNodeConstructed.mockClear();
        vi.spyOn(URL, 'createObjectURL').mockImplementation((asset) => {
            if (!(asset instanceof Blob)) {
                throw new TypeError('Expected a worklet module blob');
            }
            const url = `blob:offline-faust-mono-test-${assets.size}`;
            assets.set(url, asset);
            return url;
        });
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('registers a mono effect and returns a non-note-target node with loaded factory and sample size', async () => {
        const { context, raw } = makeOfflineContext();
        const generator = makeMonoGenerator('-double');
        const factory = generator.factory;
        if (!factory) {
            throw new Error('Expected a compiled mono factory');
        }

        const node = await createOfflineFaustEffectNode(context, generator);

        expect(node).toBeInstanceOf(FaustMonoAudioWorkletNode);
        expect(isOfflineFaustNoteTarget(node)).toBe(false);
        expect(mocks.createRegistrar).toHaveBeenCalledTimes(1);
        expect(mocks.requestReady).toHaveBeenCalledTimes(1);
        expect(createdRegistrars[0]?.port.close).toHaveBeenCalledTimes(1);

        const request = readRequest(0);
        expect(request.type).toBe('register-offline-faust-mono');
        expect(request.processorName).toMatch(/^sourdaw-offline-faust-effect-\d+$/);
        expect(request.dspName).toBe('zita_rev1_stereo');
        expect(mocks.requestReady.mock.calls[0]?.[1]).toEqual({
            type: 'register-offline-faust-mono',
            processorName: request.processorName,
            dspName: 'zita_rev1_stereo',
            factory: { json: factory.json, module: wasmModule },
        });

        expect(mocks.loadSoundfiles).toHaveBeenCalledTimes(1);
        expect(mocks.loadSoundfiles).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'ZitaRev1', inputs: 2, compile_options: '-double' }),
            factory.soundfiles,
            context
        );
        expect(mocks.monoNodeConstructed).toHaveBeenCalledExactlyOnceWith(context, {
            processorOptions: {
                name: request.processorName,
                factory: { ...factory, soundfiles: loadedSoundfiles },
                sampleSize: 8,
            },
        });

        expect(raw.addModule).toHaveBeenCalledTimes(1);
        expect(raw.scripts).toEqual([
            {
                url: expect.stringMatching(/^blob:offline-faust-mono-test-/),
                source: `globalThis[${JSON.stringify(OFFLINE_FAUST_REGISTER)}](${JSON.stringify(request.processorName)});`,
            },
        ]);
        for (const url of assets.keys()) {
            expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
        }
    });

    it('reuses the processor name per context and generator and computes single precision sampleSize 4', async () => {
        const firstContext = makeOfflineContext();
        const secondContext = makeOfflineContext();
        const generator = makeMonoGenerator('-single');
        const otherGenerator = makeMonoGenerator('-single');

        const first = await createOfflineFaustEffectNode(firstContext.context, generator);
        const second = await createOfflineFaustEffectNode(firstContext.context, generator);
        await createOfflineFaustEffectNode(firstContext.context, otherGenerator);
        await createOfflineFaustEffectNode(secondContext.context, generator);

        expect(first).not.toBe(second);
        expect(isOfflineFaustNoteTarget(first)).toBe(false);
        expect(isOfflineFaustNoteTarget(second)).toBe(false);
        expect(mocks.createRegistrar).toHaveBeenCalledTimes(3);
        const firstRequest = readRequest(0);
        expect(readRequest(1).processorName).not.toBe(firstRequest.processorName);
        expect(readRequest(2).processorName).not.toBe(firstRequest.processorName);
        expect(mocks.monoNodeConstructed).toHaveBeenNthCalledWith(1, firstContext.context, {
            processorOptions: expect.objectContaining({ name: firstRequest.processorName, sampleSize: 4 }),
        });
        expect(mocks.monoNodeConstructed).toHaveBeenNthCalledWith(2, firstContext.context, {
            processorOptions: expect.objectContaining({ name: firstRequest.processorName, sampleSize: 4 }),
        });
    });

    it('closes the registrar and evicts a failed registration so a retry registers anew', async () => {
        const { context } = makeOfflineContext();
        const generator = makeMonoGenerator();
        mocks.requestReady.mockRejectedValueOnce(new Error('mono worklet refused'));

        await expect(createOfflineFaustEffectNode(context, generator)).rejects.toThrow('mono worklet refused');
        expect(createdRegistrars[0]?.port.close).toHaveBeenCalledTimes(1);
        expect(mocks.loadSoundfiles).not.toHaveBeenCalled();
        expect(mocks.monoNodeConstructed).not.toHaveBeenCalled();
        for (const url of assets.keys()) {
            expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
        }

        const retryNode = await createOfflineFaustEffectNode(context, generator);
        expect(retryNode).toBeInstanceOf(FaustMonoAudioWorkletNode);
        expect(isOfflineFaustNoteTarget(retryNode)).toBe(false);
        expect(mocks.createRegistrar).toHaveBeenCalledTimes(2);
        expect(readRequest(1).processorName).not.toBe(readRequest(0).processorName);
    });

    it('closes the registrar and leaves the cache clean when descriptor addModule rejects', async () => {
        const { context, raw } = makeOfflineContext();
        const generator = makeMonoGenerator();
        raw.addModule.mockRejectedValueOnce(new Error('descriptor refused'));

        await expect(createOfflineFaustEffectNode(context, generator)).rejects.toThrow('descriptor refused');
        for (const url of assets.keys()) {
            expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
        }

        const retryNode = await createOfflineFaustEffectNode(context, generator);
        expect(retryNode).toBeInstanceOf(FaustMonoAudioWorkletNode);
        expect(mocks.createRegistrar).toHaveBeenCalledTimes(2);
    });

    it('refuses a generator without a compiled factory before touching the registrar', async () => {
        const { context } = makeOfflineContext();
        const generator = new FaustMonoDspGenerator();
        generator.name = 'uncompiled';

        await expect(createOfflineFaustEffectNode(context, generator)).rejects.toThrow('Faust mono factory is missing');
        expect(mocks.createRegistrar).not.toHaveBeenCalled();
        expect(mocks.requestReady).not.toHaveBeenCalled();
    });

    it('refuses malformed metadata JSON instead of constructing a half-configured node', async () => {
        const { context } = makeOfflineContext();
        const generator = makeMonoGenerator();
        const factory = generator.factory;
        if (!factory) {
            throw new Error('Expected a factory to corrupt');
        }
        generator.factory = { ...factory, json: JSON.stringify({ name: 'Zita' }) };

        await expect(createOfflineFaustEffectNode(context, generator)).rejects.toThrow(
            'Invalid Faust mono factory metadata'
        );
        expect(mocks.loadSoundfiles).not.toHaveBeenCalled();
        expect(mocks.monoNodeConstructed).not.toHaveBeenCalled();
    });
});
