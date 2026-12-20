import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFanInAudioContext, overfullInputs } from '#/helpers/__tests__/audioGraphFanIn.mock';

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
vi.mock('../pluginHostingErrors', () => ({ requireSharedArrayBuffer: vi.fn() }));

import { createBacteriaNode } from '../BacteriaNode';
import { createCrumbsNode } from '../CrumbsNode';
import { createCrustNode } from '../CrustNode';
import { createFermenterNode } from '../FermenterNode';
import { createGlutenNode } from '../GlutenNode';
import { createGrandBouleNode } from '../GrandBouleNode';
import { createGrinderNode } from '../GrinderNode';
import { createKneadNode } from '../KneadNode';
import { createLevainNode } from '../LevainNode';
import { createProofChamberNode } from '../ProofChamberNode';
import { createProofNode } from '../ProofNode';
import { createScoringNode } from '../ScoringNode';

type WrapperCreator = (
    ctx: BaseAudioContext
) => Promise<{ connect?: (dest: AudioNode) => void; workletNode?: AudioWorkletNode }>;

const creators: [string, WrapperCreator][] = [
    ['bacteria', createBacteriaNode],
    ['crumbs', createCrumbsNode],
    ['crust', createCrustNode],
    ['fermenter', createFermenterNode],
    ['gluten', createGlutenNode],
    ['grandBoule', createGrandBouleNode],
    ['grinder', createGrinderNode],
    ['knead', (ctx) => createKneadNode(ctx)],
    ['levain', createLevainNode],
    ['proofChamber', createProofChamberNode],
    ['proof', createProofNode],
    ['scoring', createScoringNode],
];

describe('offline WASM wrapper fan-in', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each(creators)('%s builds only its single worklet node and a bounded connection', async (_name, create) => {
        const graph = createFanInAudioContext();
        graph.installGlobals();
        const context = graph.markOffline();
        const destination = context.createGain();

        const result = await create(context);
        if (result.connect) {
            result.connect(destination);
        } else {
            result.workletNode!.connect(destination);
        }

        expect(graph.nodes.filter((node) => node.kind === 'audio-worklet')).toHaveLength(1);
        expect(
            overfullInputs(graph.nodes).map(
                ({ node, inputIndex, sources }) => `${node.kind}#${node.id}[${inputIndex}] <- ${sources.length}`
            )
        ).toEqual([]);
    });
});
