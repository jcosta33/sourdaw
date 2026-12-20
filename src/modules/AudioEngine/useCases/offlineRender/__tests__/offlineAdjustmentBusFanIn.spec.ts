import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFanInAudioContext, type FanInNode, overfullInputs } from '#/helpers/__tests__/audioGraphFanIn.mock';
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
        'keeps three offline %s adjustment bus chains at most two incoming connections per input',
        (effectType) => {
            const graph = createFanInAudioContext();
            graph.installGlobals();
            const context = graph.markOffline();

            const bus = () =>
                new AdjustmentBusNode({
                    context,
                    effectType,
                    parameters: {},
                    builtinDevices: {
                        createBuiltinDeviceNode: ({ context: builtContext, deviceType }) =>
                            createOfflineDeviceNode({ context: builtContext, deviceType }),
                        applyParams: (deviceNode, deviceType, params) => applyParams(deviceNode, deviceType, params),
                    },
                });
            const sources = Array.from({ length: 3 }, () => context.createGain() as unknown as FanInNode);
            const destination = context.createGain() as unknown as FanInNode;

            for (const source of sources) {
                const node = bus();
                wireAdjustmentBusChain(
                    source as unknown as AudioNode,
                    [
                        {
                            inputNode: node.inputNode,
                            outputNode: node.outputNode,
                            setBlend: () => {},
                            dispose: () => {},
                        },
                    ],
                    destination as unknown as AudioNode,
                    context
                );
            }

            expect(
                overfullInputs(graph.nodes).map(
                    ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
                )
            ).toEqual([]);

            // The three chains really arrive at the one destination: the
            // destination has one connector root and every source reaches it.
            expect(destination.inputs[0]).toHaveLength(1);
            const reachable = new Set<FanInNode>();
            const stack = [...destination.inputs[0]!];
            while (stack.length > 0) {
                const node = stack.pop()!;
                if (reachable.has(node)) {
                    continue;
                }
                reachable.add(node);
                stack.push(...node.inputs.flat());
            }
            for (const source of sources) {
                expect(reachable.has(source)).toBe(true);
                expect(source.outgoing.length).toBeGreaterThan(0);
            }
        }
    );
});
