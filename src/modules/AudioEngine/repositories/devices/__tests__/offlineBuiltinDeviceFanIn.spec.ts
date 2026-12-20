import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFanInAudioContext, type FanInGraph, overfullInputs } from '#/helpers/__tests__/audioGraphFanIn.mock';

import { BUILTIN_DEVICE_NODE_FACTORIES } from '../../deviceNodeFactory';

describe('offline built-in device fan-in', () => {
    let graph: FanInGraph;
    let context: BaseAudioContext;

    beforeEach(() => {
        graph = createFanInAudioContext();
        graph.installGlobals();
        context = graph.markOffline();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    function overfull(): string[] {
        return overfullInputs(graph.nodes).map(
            ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
        );
    }

    it.each(BUILTIN_DEVICE_NODE_FACTORIES.map((factory) => [factory.type, factory] as const))(
        'keeps %s at most two incoming connections per input when built offline',
        (_type, factory) => {
            factory.create(context);

            expect(overfull()).toEqual([]);
        }
    );

    it('leaves the live de-esser direct: its output still receives all four taps without a connector', () => {
        const liveGraph = createFanInAudioContext();
        liveGraph.installGlobals();
        const factory = BUILTIN_DEVICE_NODE_FACTORIES.find((candidate) => candidate.type === 'builtin-deesser');
        const device = factory!.create(liveGraph.ctx);

        const overfullLive = overfullInputs(liveGraph.nodes);
        expect(overfullLive).toHaveLength(1);
        expect(overfullLive[0]?.node).toBe(device.outputNode);
        expect(overfullLive[0]?.sources).toHaveLength(4);
    });
});
