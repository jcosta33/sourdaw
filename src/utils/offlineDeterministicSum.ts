/**
 * A deterministic, shallow fan-in sum for one offline context.
 *
 * Chromium's `AudioNodeInput` sums more than two connections in an
 * unordered set iteration order, and float32 addition is not associative, so
 * a mix with four or more sources into one input can change from one render
 * to the next. This connector gives every managed input the same stable
 * balanced tree instead: one unity leaf GainNode per source and a complete
 * binary tree of unity GainNodes over the leaves, so every input has at most
 * two incoming connections and the depth is O(log N).
 *
 * The state is scoped to the BaseAudioContext so every offline wiring site
 * shares one accumulator per destination input. Live graphs never call this.
 */

export type OfflineDeterministicSum = {
    connect(source: AudioNode, destination: AudioNode, inputIndex?: number): void;
    disconnect(source: AudioNode, destination: AudioNode, inputIndex?: number): void;
};

type LeafSlot = {
    leaf: GainNode;
    /** The node the leaf currently feeds: an internal tree node, or the destination at capacity 1. */
    host: AudioNode;
    source: AudioNode | null;
};

type InputPort = {
    destination: AudioNode;
    inputIndex: number;
    /** Power-of-two leaf capacity; an index without a source stays a silent unity leaf. */
    slots: LeafSlot[];
    /** Complete binary tree over the leaves, bottom level first. Empty at capacity 1 (the leaf is the root). */
    levels: GainNode[][];
    root: AudioNode;
    bySource: Map<AudioNode, LeafSlot>;
};

const sumByContext = new WeakMap<BaseAudioContext, OfflineDeterministicSum>();

function createUnityGain(context: BaseAudioContext): GainNode {
    const gain = context.createGain();
    gain.gain.value = 1;
    return gain;
}

function connectTree(port: InputPort, context: BaseAudioContext): void {
    const levels: GainNode[][] = [];
    let layer: AudioNode[] = port.slots.map((slot) => slot.leaf);
    while (layer.length > 1) {
        const next: GainNode[] = [];
        for (let index = 0; index < layer.length; index += 2) {
            const left = layer[index];
            const right = layer[index + 1];
            if (left === undefined || right === undefined) {
                throw new Error('offlineDeterministicSum: the leaf tree width must be even');
            }
            const parent = createUnityGain(context);
            left.connect(parent);
            right.connect(parent);
            next.push(parent);
        }
        levels.push(next);
        layer = next;
    }

    port.levels = levels;
    const root = layer[0];
    if (root === undefined) {
        throw new Error('offlineDeterministicSum: the leaf tree must have a root');
    }
    port.root = root;
    const bottom = levels[0];
    for (const [index, slot] of port.slots.entries()) {
        const host = levels.length === 0 ? port.destination : bottom?.[index >> 1];
        if (host === undefined) {
            throw new Error('offlineDeterministicSum: every leaf slot must have a host');
        }
        slot.host = host;
    }
    port.root.connect(port.destination, 0, port.inputIndex);
}

/** Drop every tree edge (but not source→leaf edges) before rebuilding the internals at double capacity. */
function detachTree(port: InputPort): void {
    for (const slot of port.slots) {
        slot.leaf.disconnect(slot.host);
    }
    for (const level of port.levels) {
        for (const node of level) {
            node.disconnect();
        }
    }
}

function grow(port: InputPort, context: BaseAudioContext): void {
    detachTree(port);
    const previousCapacity = port.slots.length;
    for (let index = 0; index < previousCapacity; index++) {
        port.slots.push({ leaf: createUnityGain(context), host: port.destination, source: null });
    }
    port.levels = [];
    connectTree(port, context);
}

function createPort(destination: AudioNode, inputIndex: number, context: BaseAudioContext): InputPort {
    const slot: LeafSlot = {
        leaf: createUnityGain(context),
        host: destination,
        source: null,
    };
    const port: InputPort = {
        destination,
        inputIndex,
        slots: [slot],
        levels: [],
        root: slot.leaf,
        bySource: new Map(),
    };
    slot.leaf.connect(destination, 0, inputIndex);
    return port;
}

export function offlineDeterministicSum(context: BaseAudioContext): OfflineDeterministicSum {
    const existing = sumByContext.get(context);
    if (existing) {
        return existing;
    }

    const ports = new Map<AudioNode, Map<number, InputPort>>();

    function portFor(destination: AudioNode, inputIndex: number): InputPort {
        let byInput = ports.get(destination);
        if (!byInput) {
            byInput = new Map();
            ports.set(destination, byInput);
        }
        let port = byInput.get(inputIndex);
        if (!port) {
            port = createPort(destination, inputIndex, context);
            byInput.set(inputIndex, port);
        }
        return port;
    }

    const sum: OfflineDeterministicSum = {
        connect(source, destination, inputIndex = 0) {
            const port = portFor(destination, inputIndex);
            if (port.bySource.has(source)) {
                return;
            }
            let slot = port.slots.find((candidate) => candidate.source === null);
            if (!slot) {
                grow(port, context);
                slot = port.slots.find((candidate) => candidate.source === null);
                if (!slot) {
                    throw new Error('offlineDeterministicSum: growing the leaf tree left no free slot');
                }
            }
            slot.source = source;
            port.bySource.set(source, slot);
            source.connect(slot.leaf);
        },
        disconnect(source, destination, inputIndex = 0) {
            const port = ports.get(destination)?.get(inputIndex);
            const slot = port?.bySource.get(source);
            if (!port || !slot) {
                return;
            }
            port.bySource.delete(source);
            slot.source = null;
            source.disconnect(slot.leaf);
        },
    };

    sumByContext.set(context, sum);
    return sum;
}
