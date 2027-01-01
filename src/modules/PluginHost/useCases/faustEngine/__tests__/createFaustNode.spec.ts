// @vitest-environment node
import {
    type FaustDspFactory,
    FaustMonoDspGenerator,
    type FaustMonoAudioWorkletNode,
    FaustPolyDspGenerator,
} from '@grame/faustwasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { createFaustNode } from '../createFaustNode';
import { faustEngineState } from '../faustEngineState';
import { registerFaustDSP } from '../registerFaustDSP';

const mocks = vi.hoisted(() => ({
    createOfflineEffect: vi.fn(),
    createOfflinePoly: vi.fn(),
}));

vi.mock('../../../repositories/faust/createOfflineFaustEffectNode', () => ({
    createOfflineFaustEffectNode: mocks.createOfflineEffect,
}));
vi.mock('../../../repositories/faust/createOfflineFaustNode', () => ({
    createOfflineFaustNode: mocks.createOfflinePoly,
}));
vi.mock('@grame/faustwasm', async () => import('@grame/faustwasm/dist/esm/index.js'));

class OfflineContextStub {}

const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
const wasmModule = new WebAssembly.Module(wasmBytes);

function makeOfflineContext(): OfflineAudioContext {
    const context: OfflineAudioContext = Object.create(OfflineContextStub.prototype);
    return context;
}

function makeLiveContext(): BaseAudioContext {
    const context: BaseAudioContext = Object.create(Object.prototype);
    return context;
}

function fakeNode(tag: string): FaustMonoAudioWorkletNode {
    return Object.assign(Object.create(Object.prototype), { tag });
}

function registerMono(name: string): { entryId: string; generator: FaustMonoDspGenerator } {
    const entry = registerFaustDSP(name, 'process = _;', [], false);
    const generator = new FaustMonoDspGenerator();
    generator.name = name;
    const factory: FaustDspFactory = {
        code: wasmBytes,
        module: wasmModule,
        cfactory: 0,
        soundfiles: {},
        poly: false,
        shaKey: `sha-${name}`,
        json: JSON.stringify({ name, inputs: 2, outputs: 2, compile_options: '-single', meta: [], ui: [] }),
    };
    generator.factory = factory;
    entry.generator = generator;
    entry.compiled = true;
    return { entryId: entry.id, generator };
}

function registerPoly(name: string): { entryId: string; generator: FaustPolyDspGenerator } {
    const entry = registerFaustDSP(name, 'process = _;', [], true);
    const generator = new FaustPolyDspGenerator();
    generator.name = name;
    entry.generator = generator;
    entry.compiled = true;
    return { entryId: entry.id, generator };
}

describe('createFaustNode offline mono effect routing', () => {
    beforeEach(() => {
        vi.stubGlobal('OfflineAudioContext', OfflineContextStub);
        mocks.createOfflineEffect.mockReset();
        mocks.createOfflinePoly.mockReset();
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        faustEngineState.modules.clear();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('routes a mono generator on OfflineAudioContext to createOfflineFaustEffectNode, never vendor createNode', async () => {
        const { entryId, generator } = registerMono('Faust Zita Rev1');
        const offlineContext = makeOfflineContext();
        const expectedNode = fakeNode('offline-mono-effect');
        mocks.createOfflineEffect.mockResolvedValue(expectedNode);
        const vendorCreateNode = vi.spyOn(generator, 'createNode');

        const node = await createFaustNode(entryId, offlineContext);

        expect(node).toBe(expectedNode);
        expect(mocks.createOfflineEffect).toHaveBeenCalledExactlyOnceWith(offlineContext, generator);
        expect(mocks.createOfflinePoly).not.toHaveBeenCalled();
        expect(vendorCreateNode).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('keeps the poly offline branch on createOfflineFaustNode for FaustPolyDspGenerator', async () => {
        const { entryId, generator } = registerPoly('Poly Synth');
        const offlineContext = makeOfflineContext();
        const expectedNode = fakeNode('offline-poly');
        mocks.createOfflinePoly.mockResolvedValue(expectedNode);
        const vendorCreateNode = vi.spyOn(generator, 'createNode');

        const node = await createFaustNode(entryId, offlineContext);

        expect(node).toBe(expectedNode);
        expect(mocks.createOfflinePoly).toHaveBeenCalledExactlyOnceWith(offlineContext, generator, 8);
        expect(mocks.createOfflineEffect).not.toHaveBeenCalled();
        expect(vendorCreateNode).not.toHaveBeenCalled();
    });

    it('uses vendor generator.createNode on a live context for mono effects', async () => {
        const { entryId, generator } = registerMono('Live Zita Rev1');
        const liveContext = makeLiveContext();
        const expectedNode = fakeNode('live-vendor-mono');
        mocks.createOfflineEffect.mockResolvedValue(fakeNode('unused-offline'));
        const vendorCreateNode = vi
            .spyOn(generator, 'createNode')
            .mockImplementation(() => Promise.resolve(expectedNode));

        const node = await createFaustNode(entryId, liveContext);

        expect(node).toBe(expectedNode);
        expect(vendorCreateNode).toHaveBeenCalledTimes(1);
        expect(vendorCreateNode.mock.calls[0]?.[0]).toBe(liveContext);
        expect(mocks.createOfflineEffect).not.toHaveBeenCalled();
        expect(mocks.createOfflinePoly).not.toHaveBeenCalled();
    });

    it('logs a warning and returns null when offline mono effect creation rejects, without falling back to vendor', async () => {
        const { entryId, generator } = registerMono('Broken Spring Reverb');
        const offlineContext = makeOfflineContext();
        mocks.createOfflineEffect.mockRejectedValue(new Error('mono worklet bootstrap failed'));
        const vendorCreateNode = vi.spyOn(generator, 'createNode');

        await expect(createFaustNode(entryId, offlineContext)).resolves.toBeNull();
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Broken Spring Reverb'),
            'mono worklet bootstrap failed'
        );
        expect(vendorCreateNode).not.toHaveBeenCalled();
    });

    it('logs a warning and returns null when offline poly node creation rejects', async () => {
        const { entryId } = registerPoly('Broken Poly');
        const offlineContext = makeOfflineContext();
        mocks.createOfflinePoly.mockRejectedValue(new Error('poly worklet bootstrap failed'));

        await expect(createFaustNode(entryId, offlineContext)).resolves.toBeNull();
        expect(mocks.createOfflineEffect).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Broken Poly'),
            'poly worklet bootstrap failed'
        );
    });
});
