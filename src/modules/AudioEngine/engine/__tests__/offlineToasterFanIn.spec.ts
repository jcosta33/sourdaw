import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFanInAudioContext, overfullInputs } from '#/helpers/__tests__/audioGraphFanIn.mock';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { createToasterNode } from '../ToasterNode';

vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
    fetchWasmModule: vi.fn().mockResolvedValue({
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        commit: vi.fn(),
        release: vi.fn(),
    }),
    createReadyHandshake: vi.fn(() => ({
        promise: Promise.resolve({}),
        onMessage: () => 'late' as const,
        reject: () => 'late' as const,
        isSettled: () => true,
    })),
}));

vi.mock('../../worklets/toasterProcessor.ts?worker&url', () => ({ default: 'toaster-processor-url' }));

describe('offline Toaster internal fan-in', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('keeps every Toaster output and pad input at most two incoming connections', async () => {
        const graph = createFanInAudioContext();
        graph.installGlobals();
        const context = graph.markOffline();
        const toaster = await createToasterNode(context);
        const destination = context.createGain();

        // The live connect() and the offline pad-route helper's leaf/sum shape.
        toaster.connect(destination);
        for (let pad = 0; pad < 16; pad++) {
            const leaf = context.createGain();
            toaster.connectPadOutput?.(pad, leaf);
            offlineDeterministicSum(context).connect(leaf, destination);
        }

        expect(
            overfullInputs(graph.nodes).map(
                ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
            )
        ).toEqual([]);
    });
});
