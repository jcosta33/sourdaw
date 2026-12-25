import { COMPRESSOR_AUTO_MAKEUP_TWIN_NODE } from '../../models/DeviceParamLaws';

import { DYNAMICS_COMPRESSOR_DEVICE_TYPES } from './resolveDynamicsWarmupFrameCount';

const DYNAMICS_COMPRESSOR_TYPE_SET: ReadonlySet<string> = new Set(DYNAMICS_COMPRESSOR_DEVICE_TYPES);

type WarmupDeviceEntry = {
    deviceType: string;
    node?: {
        nodes?: readonly unknown[];
        namedNodes?: Readonly<Record<string, unknown>>;
    };
};

type WarmupParam = {
    value: number;
    setValueAtTime: (value: number, startTime: number) => unknown;
};

type WarmupCompressorNode = {
    attack?: WarmupParam;
    release?: WarmupParam;
};

function isWarmupParam(value: unknown): value is WarmupParam {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as { value?: unknown }).value === 'number' &&
        typeof (value as { setValueAtTime?: unknown }).setValueAtTime === 'function'
    );
}

function toWarmupCompressorNode(value: unknown): WarmupCompressorNode | null {
    if (!value || typeof value !== 'object') {
        return null;
    }
    const candidate = value as { attack?: unknown; release?: unknown };
    const result: WarmupCompressorNode = {};
    if (isWarmupParam(candidate.attack)) {
        result.attack = candidate.attack;
    }
    if (isWarmupParam(candidate.release)) {
        result.release = candidate.release;
    }
    return result;
}

function collectEntryNodes(entry: WarmupDeviceEntry, nodes: WarmupCompressorNode[]): void {
    if (!DYNAMICS_COMPRESSOR_TYPE_SET.has(entry.deviceType) || !entry.node) {
        return;
    }
    let rawMain: unknown = entry.node.nodes?.[0];
    if (entry.deviceType === 'builtin-limiter') {
        rawMain = entry.node.namedNodes?.comp ?? entry.node.nodes?.[0];
    }
    const main = toWarmupCompressorNode(rawMain);
    if (main) {
        nodes.push(main);
    }
    const twin = toWarmupCompressorNode(entry.node.namedNodes?.[COMPRESSOR_AUTO_MAKEUP_TWIN_NODE]);
    if (twin) {
        nodes.push(twin);
    }
}

export function collectDynamicsCompressorNodes(
    deviceEntriesByTrack: ReadonlyMap<string, readonly WarmupDeviceEntry[]>
): WarmupCompressorNode[] {
    const nodes: WarmupCompressorNode[] = [];
    for (const entries of deviceEntriesByTrack.values()) {
        for (const entry of entries) {
            collectEntryNodes(entry, nodes);
        }
    }
    return nodes;
}
