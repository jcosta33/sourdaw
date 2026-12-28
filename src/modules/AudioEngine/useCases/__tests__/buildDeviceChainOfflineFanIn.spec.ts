import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createFanInAudioContext, type FanInGraph, overfullInputs } from '#/helpers/__tests__/audioGraphFanIn.mock';

import { setAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';
import { type Device } from '../../models/TrackViewTypes';
import { buildDeviceChain } from '../buildDeviceChain';

// The real builtin factories build the real delay; only the registry is
// replaced so a source instrument can be a zero-input worklet without WASM.
vi.mock('../../repositories/deviceStrategy/setupDeviceStrategies', async () => {
    const { createOfflineDeviceNode } = await vi.importActual<typeof import('../../repositories/deviceNodeFactory')>(
        '../../repositories/deviceNodeFactory'
    );
    return {
        createDeviceRegistry: () => ({
            createDevice: async (ctx: BaseAudioContext, device: Device) => {
                if (device.type === 'test-source') {
                    const worklet = new AudioWorkletNode(ctx, 'test-source', { numberOfInputs: 0 });
                    return {
                        node: { inputNode: worklet, outputNode: worklet, nodes: [worklet] },
                        acceptsNotes: true,
                        setParam: () => {},
                        setBypass: () => {},
                    };
                }
                const node = createOfflineDeviceNode({ context: ctx, deviceType: device.type, device });
                if (!node) {
                    throw new Error(`No test node for ${device.type}`);
                }
                return { node, acceptsNotes: false, setParam: () => {}, setBypass: () => {} };
            },
        }),
    };
});

vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    compileFaustDSP: vi.fn(),
    createFaustNode: vi.fn(),
    isFaustModule: () => false,
    isFaustInstrumentModule: () => false,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function device(id: string, type: string): Device {
    return { id, name: type, type, bypassed: false, parameterValues: {} };
}

describe('buildDeviceChain offline source fan-in', () => {
    let graph: FanInGraph;

    beforeEach(() => {
        graph = createFanInAudioContext();
        graph.installGlobals();
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    });

    function overfull(): string[] {
        return overfullInputs(graph.nodes).map(
            ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
        );
    }

    async function build(types: readonly string[]): Promise<void> {
        const input = graph.ctx.createGain();
        const output = graph.ctx.createGain();
        await buildDeviceChain(
            graph.ctx,
            types.map((type, index) => device(`${type}-${index}`, type)),
            input,
            output
        );
    }

    it('keeps a source instrument after the builtin delay at most two incoming per input', async () => {
        await build(['builtin-delay', 'test-source']);

        expect(overfull()).toEqual([]);
    });

    it('keeps a source instrument before the builtin delay at most two incoming per input', async () => {
        await build(['test-source', 'builtin-delay']);

        expect(overfull()).toEqual([]);
    });

    it('keeps two source instruments and a following effect at most two incoming per input', async () => {
        await build(['builtin-delay', 'test-source', 'test-source', 'builtin-chorus']);

        expect(overfull()).toEqual([]);
    });
});
