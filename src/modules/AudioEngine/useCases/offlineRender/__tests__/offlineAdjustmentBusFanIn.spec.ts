import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFanInAudioContext, overfullInputs } from '#/helpers/__tests__/audioGraphFanIn.mock';
import { type AdjustmentEffectType } from '#/modules/Arrangement/stores';

import { AdjustmentBusNode } from '../../../engine/AdjustmentBusNode';
import { applyParams } from '../../../repositories/applyParams';
import { createOfflineDeviceNode } from '../../../repositories/deviceNodeFactory';

import { wireAdjustmentBusChain } from '../wireAdjustmentBusChain';

const adjustmentEffectTypes: readonly AdjustmentEffectType[] = [
    'eq',
    'compressor',
    'reverb',
    'delay',
    'saturation',
    'filter',
    'stereo-width',
    'volume',
    'pan',
];

describe('offline adjustment bus fan-in', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each(adjustmentEffectTypes)(
        'keeps the offline %s adjustment bus at most two incoming connections per input',
        (effectType) => {
            const graph = createFanInAudioContext();
            graph.installGlobals();
            const context = graph.markOffline();
            const bus = new AdjustmentBusNode({
                context,
                effectType,
                parameters: {},
                builtinDevices: {
                    createBuiltinDeviceNode: ({ context: builtContext, deviceType }) =>
                        createOfflineDeviceNode({ context: builtContext, deviceType }),
                    applyParams: (deviceNode, deviceType, params) => applyParams(deviceNode, deviceType, params),
                },
            });
            const source = context.createGain();
            const destination = context.createGain();

            wireAdjustmentBusChain(
                source,
                [
                    {
                        inputNode: bus.inputNode,
                        outputNode: bus.outputNode,
                        setBlend: () => {},
                        dispose: () => {},
                    },
                ],
                destination,
                context
            );

            expect(
                overfullInputs(graph.nodes).map(
                    ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
                )
            ).toEqual([]);
        }
    );
});
