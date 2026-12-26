import { describe, expect, it } from 'vitest';

import { offlineDeterministicSum } from '../offlineDeterministicSum';

type FakeConnectCall = { destination: FakeNode; outputIndex: number; inputIndex: number };

type FakeNode = {
    name: string;
    numberOfInputs: number;
    gain: { value: number };
    /** Incoming connections per input index, one entry per connection. */
    inputs: FakeNode[][];
    outgoing: FakeConnectCall[];
    connectCalls: FakeConnectCall[];
    connect: (destination: FakeNode, outputIndex?: number, inputIndex?: number) => void;
    disconnect: (destination?: FakeNode, outputIndex?: number, inputIndex?: number) => void;
};

function fakeNode(name: string, numberOfInputs: number, withGain = false): FakeNode {
    const node: FakeNode = {
        name,
        numberOfInputs,
        gain: { value: withGain ? -1 : 0 },
        inputs: Array.from({ length: numberOfInputs }, () => []),
        outgoing: [],
        connectCalls: [],
        connect(destination, outputIndex = 0, inputIndex = 0) {
            const call = { destination, outputIndex, inputIndex };
            node.connectCalls.push(call);
            node.outgoing.push(call);
            destination.inputs[inputIndex]!.push(node);
        },
        disconnect(destination, outputIndex = 0, inputIndex) {
            for (const call of [...node.outgoing]) {
                if (destination !== undefined && call.destination !== destination) {
                    continue;
                }
                if (destination !== undefined && inputIndex !== undefined && call.inputIndex !== inputIndex) {
                    continue;
                }
                if (destination !== undefined && inputIndex === undefined && outputIndex !== call.outputIndex) {
                    continue;
                }
                const incoming = call.destination.inputs[call.inputIndex]!;
                const position = incoming.indexOf(node);
                if (position >= 0) {
                    incoming.splice(position, 1);
                }
                node.outgoing.splice(node.outgoing.indexOf(call), 1);
            }
        },
    };
    return node;
}

function asAudioNode(node: FakeNode): AudioNode {
    return node as unknown as AudioNode;
}

function fakeContext(): {
    context: BaseAudioContext;
    gains: FakeNode[];
    createGain: () => FakeNode;
} {
    const gains: FakeNode[] = [];
    const createGain = (): FakeNode => {
        const gain = fakeNode(`gain-${gains.length}`, 1, true);
        gains.push(gain);
        return gain;
    };
    return { context: { createGain } as unknown as BaseAudioContext, gains, createGain };
}

function reachableFromDestination(destination: FakeNode, inputIndex = 0): Set<FakeNode> {
    const seen = new Set<FakeNode>();
    const stack = [...destination.inputs[inputIndex]!];
    while (stack.length > 0) {
        const node = stack.pop()!;
        if (seen.has(node)) {
            continue;
        }
        seen.add(node);
        for (const incoming of node.inputs) {
            stack.push(...incoming);
        }
    }
    return seen;
}

/** Longest gain-node path from `source` to `destination`, in gain nodes (destination excluded). */
function depthThroughGains(source: FakeNode, destination: FakeNode): number {
    const visit = (node: FakeNode, depth: number): number => {
        if (node === destination) {
            return depth;
        }
        let longest = -Infinity;
        for (const call of node.outgoing) {
            const next = visit(call.destination, depth + (call.destination === destination ? 0 : 1));
            longest = Math.max(longest, next);
        }
        return longest;
    };
    return visit(source, 0);
}

function nextPowerOfTwo(value: number): number {
    let capacity = 1;
    while (capacity < value) {
        capacity *= 2;
    }
    return capacity;
}

describe('offlineDeterministicSum', () => {
    it.each([1, 2, 3, 4, 5, 6, 7, 8])(
        'builds a bounded shallow tree for %i sources and preserves the destination input index',
        (sourceCount) => {
            const { context, gains } = fakeContext();
            const destination = fakeNode('destination', 2);
            const sources = Array.from({ length: sourceCount }, (_, index) => fakeNode(`source-${index}`, 0));
            const sum = offlineDeterministicSum(context);

            for (const source of sources) {
                sum.connect(asAudioNode(source), destination as unknown as AudioNode, 1);
            }

            // Every managed input stays at or below the two-connection sum threshold.
            for (const node of [...gains, destination]) {
                for (const incoming of node.inputs) {
                    expect(incoming.length).toBeLessThanOrEqual(2);
                }
            }
            expect(destination.inputs[0]).toHaveLength(0);
            expect(destination.inputs[1]).toHaveLength(1);
            const root = destination.inputs[1]![0]!;
            expect(root.connectCalls).toContainEqual({
                destination,
                outputIndex: 0,
                inputIndex: 1,
            });

            const reachable = reachableFromDestination(destination, 1);
            for (const source of sources) {
                expect(reachable.has(source)).toBe(true);
                expect(depthThroughGains(source, destination)).toBeLessThanOrEqual(
                    Math.ceil(Math.log2(sourceCount)) + 1
                );
            }

            // The live tree is capacity leaves plus capacity - 1 internals; rebuilding on doubling
            // keeps the total allocated gains linear in the leaf count.
            const capacity = nextPowerOfTwo(sourceCount);
            const liveGains = gains.filter((gain) => reachable.has(gain));
            expect(liveGains.length).toBeGreaterThanOrEqual(sourceCount);
            expect(liveGains.length).toBeLessThanOrEqual(2 * capacity - 1);
            expect(gains.length).toBeLessThanOrEqual(4 * capacity);
            for (const gain of gains) {
                expect(gain.gain.value).toBe(1);
            }
        }
    );

    it('is idempotent for a source already on the port', () => {
        const { context, gains } = fakeContext();
        const destination = fakeNode('destination', 1);
        const source = fakeNode('source', 0);
        const sum = offlineDeterministicSum(context);

        sum.connect(asAudioNode(source), destination as unknown as AudioNode);
        const afterFirstConnect = gains.length;
        sum.connect(asAudioNode(source), destination as unknown as AudioNode);
        sum.connect(asAudioNode(source), destination as unknown as AudioNode);

        expect(gains.length).toBe(afterFirstConnect);
        expect(afterFirstConnect).toBe(1);
        expect(destination.inputs[0]).toHaveLength(1);
        expect(source.outgoing).toHaveLength(1);
        expect(reachableFromDestination(destination).has(source)).toBe(true);
    });

    it('disconnects one source without disturbing the rest, and reconnecting reuses its leaf', () => {
        const { context, gains } = fakeContext();
        const destination = fakeNode('destination', 1);
        const sources = Array.from({ length: 4 }, (_, index) => fakeNode(`source-${index}`, 0));
        const sum = offlineDeterministicSum(context);
        for (const source of sources) {
            sum.connect(asAudioNode(source), destination as unknown as AudioNode);
        }
        const gainsAfterConnect = gains.length;
        const removed = sources[1]!;
        // A second outgoing edge the sum does not own: disconnecting the sum
        // edge must not take this one with it.
        const unrelated = fakeNode('unrelated', 1);
        removed.connect(unrelated);

        sum.disconnect(asAudioNode(removed), destination as unknown as AudioNode);

        const reachable = reachableFromDestination(destination);
        expect(reachable.has(removed)).toBe(false);
        expect(removed.outgoing).toEqual([{ destination: unrelated, outputIndex: 0, inputIndex: 0 }]);
        expect(unrelated.inputs[0]).toContain(removed);
        const stillConnected = sources.filter((_, index) => index !== 1);
        for (const source of stillConnected) {
            expect(reachable.has(source)).toBe(true);
        }
        for (const node of [...gains, destination]) {
            for (const incoming of node.inputs) {
                expect(incoming.length).toBeLessThanOrEqual(2);
            }
        }
        expect(destination.inputs[0]).toHaveLength(1);

        // Reconnecting reuses the silent leaf rather than allocating a new one.
        sum.connect(asAudioNode(removed), destination as unknown as AudioNode);
        expect(gains.length).toBe(gainsAfterConnect);
        const reconnected = reachableFromDestination(destination);
        for (const source of sources) {
            expect(reconnected.has(source)).toBe(true);
        }
        expect(destination.inputs[0]).toHaveLength(1);
        for (const node of [...gains, destination]) {
            for (const incoming of node.inputs) {
                expect(incoming.length).toBeLessThanOrEqual(2);
            }
        }
    });

    it('keeps one source connected to two destination ports isolated per port', () => {
        const { context, gains } = fakeContext();
        const destination = fakeNode('destination', 2);
        const source = fakeNode('source', 0);
        const sum = offlineDeterministicSum(context);

        sum.connect(asAudioNode(source), destination as unknown as AudioNode, 0);
        sum.connect(asAudioNode(source), destination as unknown as AudioNode, 1);

        expect(reachableFromDestination(destination, 0).has(source)).toBe(true);
        expect(reachableFromDestination(destination, 1).has(source)).toBe(true);
        expect(source.outgoing).toHaveLength(2);
        for (const node of [...gains, destination]) {
            for (const incoming of node.inputs) {
                expect(incoming.length).toBeLessThanOrEqual(2);
            }
        }

        sum.disconnect(asAudioNode(source), destination as unknown as AudioNode, 0);

        expect(reachableFromDestination(destination, 0).has(source)).toBe(false);
        expect(reachableFromDestination(destination, 1).has(source)).toBe(true);
        expect(source.outgoing).toHaveLength(1);

        sum.disconnect(asAudioNode(source), destination as unknown as AudioNode, 1);

        expect(reachableFromDestination(destination, 1).has(source)).toBe(false);
        expect(source.outgoing).toHaveLength(0);
    });

    it('keeps separate accumulators per destination input and tolerates unknown disconnects', () => {
        const { context } = fakeContext();
        const destination = fakeNode('destination', 2);
        const first = fakeNode('first', 0);
        const second = fakeNode('second', 0);
        const sum = offlineDeterministicSum(context);

        sum.connect(asAudioNode(first), destination as unknown as AudioNode, 0);
        sum.connect(asAudioNode(second), destination as unknown as AudioNode, 1);

        expect(destination.inputs[0]).toHaveLength(1);
        expect(destination.inputs[1]).toHaveLength(1);
        expect(reachableFromDestination(destination, 0).has(first)).toBe(true);
        expect(reachableFromDestination(destination, 0).has(second)).toBe(false);
        expect(reachableFromDestination(destination, 1).has(second)).toBe(true);

        expect(() => sum.disconnect(asAudioNode(first), destination as unknown as AudioNode, 1)).not.toThrow();
        expect(() =>
            sum.disconnect(asAudioNode(fakeNode('unknown', 0)), destination as unknown as AudioNode, 0)
        ).not.toThrow();
        expect(reachableFromDestination(destination, 0).has(first)).toBe(true);
        expect(reachableFromDestination(destination, 1).has(second)).toBe(true);
    });

    it('returns the same context-scoped connector for repeated calls', () => {
        const { context } = fakeContext();
        expect(offlineDeterministicSum(context)).toBe(offlineDeterministicSum(context));
    });
});
