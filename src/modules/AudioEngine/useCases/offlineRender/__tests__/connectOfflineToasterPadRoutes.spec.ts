import { describe, expect, it, vi } from 'vitest';

import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { connectOfflineToasterPadRoutes } from '../connectOfflineToasterPadRoutes';

import type { OfflineTrackStrip } from '../types';

type RouteTrack = Parameters<typeof connectOfflineToasterPadRoutes>[0]['tracks'][number];
type ConnectPadOutput = NonNullable<DeviceNodeEntry['strategy']['connectPadOutput']>;
type SetPadDryRouted = NonNullable<DeviceNodeEntry['strategy']['setPadDryRouted']>;

type FakeGain = {
    gain: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function fakeContext(): { context: BaseAudioContext; createGain: ReturnType<typeof vi.fn> } {
    const createGain = vi.fn((): FakeGain => ({
        gain: { value: -1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
    }));
    return { context: { createGain } as unknown as BaseAudioContext, createGain };
}

function destinationNode(context: BaseAudioContext, connect: ReturnType<typeof vi.fn> = vi.fn()): AudioNode {
    return { context, connect, disconnect: vi.fn() } as unknown as AudioNode;
}

function track(id: string, parentId: string | null = null, deviceType?: string): RouteTrack {
    return { id, parentId, devices: deviceType ? [{ type: deviceType }] : [] };
}

function strip(inputNode: AudioNode): OfflineTrackStrip {
    return { inputNode } as OfflineTrackStrip;
}

function toasterEntry(connectPadOutput: ConnectPadOutput, setPadDryRouted: SetPadDryRouted): DeviceNodeEntry {
    const audioNode = {} as AudioNode;
    const node: DeviceNodeEntry['node'] = { inputNode: audioNode, outputNode: audioNode, nodes: [audioNode] };
    return {
        deviceId: 'toaster-device',
        deviceType: 'toaster',
        contributesAudio: true,
        node,
        strategy: {
            node,
            acceptsNotes: true,
            setParam: vi.fn<(name: string, value: number) => void>(),
            resolveOfflineAutomation: () => null,
            connectPadOutput,
            setPadDryRouted,
        },
    };
}

describe('connectOfflineToasterPadRoutes', () => {
    it('routes all sixteen pad outputs into their child strips through unity leaves before transferring dry ownership', () => {
        const parent = track('parent', null, 'toaster');
        const children = Array.from({ length: 16 }, (_, index) => track(`pad-${index}`, parent.id));
        const connectPadOutput = vi.fn<ConnectPadOutput>();
        const setPadDryRouted = vi.fn<SetPadDryRouted>();
        const { context, createGain } = fakeContext();
        const destinations = children.map(() => destinationNode(context));
        const trackStripsById = new Map(children.map((child, index) => [child.id, strip(destinations[index]!)]));

        connectOfflineToasterPadRoutes({
            tracks: [parent, ...children],
            trackStripsById,
            deviceEntriesByTrack: new Map([[parent.id, [toasterEntry(connectPadOutput, setPadDryRouted)]]]),
        });

        // One unity pad leaf per pad plus the connector's leaf for that pad's port.
        expect(createGain).toHaveBeenCalledTimes(32);
        const leaves: FakeGain[] = [];
        for (let padIndex = 0; padIndex < 16; padIndex++) {
            const args = connectPadOutput.mock.calls[padIndex]!;
            expect(args[0]).toBe(padIndex);
            const leaf = args[1] as unknown as FakeGain;
            leaves.push(leaf);
            expect(leaf.gain.value).toBe(1);
            // The pad's leaf feeds the connector's own unity leaf, whose root connection feeds the child strip.
            const connectorLeaf = leaf.connect.mock.calls[0]![0] as FakeGain;
            expect(connectorLeaf.gain.value).toBe(1);
            expect(connectorLeaf.connect).toHaveBeenCalledWith(destinations[padIndex], 0, 0);
            expect(setPadDryRouted).toHaveBeenNthCalledWith(padIndex + 1, padIndex, true);
            expect(connectPadOutput.mock.invocationCallOrder[padIndex]).toBeLessThan(
                setPadDryRouted.mock.invocationCallOrder[padIndex]!
            );
        }
        expect(new Set(leaves).size).toBe(16);
    });

    it('does not surrender parent dry ownership without a complete child route', () => {
        const parent = track('parent', null, 'toaster');
        const child = track('child', parent.id);
        const setPadDryRouted = vi.fn<SetPadDryRouted>();
        const { context } = fakeContext();

        connectOfflineToasterPadRoutes({
            tracks: [parent, child],
            trackStripsById: new Map([[child.id, strip(destinationNode(context))]]),
            deviceEntriesByTrack: new Map([[parent.id, [toasterEntry(vi.fn<ConnectPadOutput>(), setPadDryRouted)]]]),
        });
        expect(setPadDryRouted).toHaveBeenCalledWith(0, true);

        setPadDryRouted.mockClear();
        connectOfflineToasterPadRoutes({
            tracks: [parent, child],
            trackStripsById: new Map(),
            deviceEntriesByTrack: new Map([[parent.id, [toasterEntry(vi.fn<ConnectPadOutput>(), setPadDryRouted)]]]),
        });
        expect(setPadDryRouted).not.toHaveBeenCalled();
    });

    it('preserves pad indexes when an earlier sibling has no render strip', () => {
        const parent = track('parent', null, 'toaster');
        const first = track('pad-0', parent.id);
        const second = track('pad-1', parent.id);
        const connectPadOutput = vi.fn<ConnectPadOutput>();
        const setPadDryRouted = vi.fn<SetPadDryRouted>();
        const { context } = fakeContext();
        const secondInput = destinationNode(context);

        connectOfflineToasterPadRoutes({
            tracks: [parent, first, second],
            trackStripsById: new Map([[second.id, strip(secondInput)]]),
            deviceEntriesByTrack: new Map([[parent.id, [toasterEntry(connectPadOutput, setPadDryRouted)]]]),
        });

        expect(connectPadOutput).toHaveBeenCalledWith(1, expect.objectContaining({ gain: { value: 1 } }));
        const leaf = connectPadOutput.mock.calls[0]![1] as unknown as FakeGain;
        const connectorLeaf = leaf.connect.mock.calls[0]![0] as FakeGain;
        expect(connectorLeaf.connect).toHaveBeenCalledWith(secondInput, 0, 0);
        expect(setPadDryRouted).toHaveBeenCalledWith(1, true);
    });
});
