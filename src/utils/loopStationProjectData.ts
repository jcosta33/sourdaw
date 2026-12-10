import { isRecord } from './structuralEquality';

export type CommittedLoopLayer = {
    id: string;
    layerIndex: number;
    recordedAt: string;
    muted: boolean;
    volume: number;
    mixedOverdub?: true;
};

export type CommittedLoopSlot = {
    id: string;
    trackId: string;
    row: number;
    column: number;
    lengthBeats: number;
    audioBufferId: string;
    layers: CommittedLoopLayer[];
    volume: number;
    quantize: boolean;
    fadeBeats: number;
};

/** The root slot and the named-project snapshot use the same ordinary PCM ownership record. */
export type CommittedLoopStation = { slots: CommittedLoopSlot[] };

const STATION_KEYS = new Set(['slots']);
const SLOT_KEYS = new Set([
    'id',
    'trackId',
    'row',
    'column',
    'lengthBeats',
    'audioBufferId',
    'layers',
    'volume',
    'quantize',
    'fadeBeats',
]);
const LAYER_KEYS = new Set(['id', 'layerIndex', 'recordedAt', 'muted', 'volume', 'mixedOverdub']);

function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
    return Object.keys(value).every((key) => keys.has(key));
}

function isId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isNonnegativeNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isIndex(value: unknown): value is number {
    return isNonnegativeNumber(value) && Number.isSafeInteger(value);
}

function isUnitGain(value: unknown): value is number {
    return isNonnegativeNumber(value) && value <= 1;
}

function isCommittedLoopLayer(value: unknown, index: number): value is CommittedLoopLayer {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, LAYER_KEYS) &&
        isId(value.id) &&
        value.layerIndex === index &&
        typeof value.recordedAt === 'string' &&
        Number.isFinite(Date.parse(value.recordedAt)) &&
        typeof value.muted === 'boolean' &&
        isUnitGain(value.volume) &&
        (index === 0 ? value.mixedOverdub === undefined : value.mixedOverdub === true)
    );
}

export function isCommittedLoopSlot(value: unknown): value is CommittedLoopSlot {
    if (
        !isRecord(value) ||
        !hasOnlyKeys(value, SLOT_KEYS) ||
        !isId(value.id) ||
        !isId(value.trackId) ||
        !isIndex(value.row) ||
        !isIndex(value.column) ||
        !isNonnegativeNumber(value.lengthBeats) ||
        value.lengthBeats === 0 ||
        !isId(value.audioBufferId) ||
        !Array.isArray(value.layers) ||
        value.layers.length === 0 ||
        !value.layers.every(isCommittedLoopLayer) ||
        !isUnitGain(value.volume) ||
        typeof value.quantize !== 'boolean' ||
        !isNonnegativeNumber(value.fadeBeats)
    ) {
        return false;
    }
    return value.layers.at(-1)?.id === value.audioBufferId;
}

export function isCommittedLoopStation(value: unknown): value is CommittedLoopStation {
    if (!isRecord(value) || !hasOnlyKeys(value, STATION_KEYS) || !Array.isArray(value.slots)) {
        return false;
    }
    const slotIds = new Set<string>();
    const padIds = new Set<string>();
    const layerIds = new Set<string>();
    for (const slot of value.slots) {
        if (!isCommittedLoopSlot(slot)) {
            return false;
        }
        const padId = JSON.stringify([slot.trackId, slot.row]);
        if (slotIds.has(slot.id) || padIds.has(padId)) {
            return false;
        }
        slotIds.add(slot.id);
        padIds.add(padId);
        for (const { id } of slot.layers) {
            if (layerIds.has(id)) {
                return false;
            }
            layerIds.add(id);
        }
    }
    return true;
}

export function readCommittedLoopStation(value: unknown): CommittedLoopStation {
    if (value === undefined) {
        return { slots: [] };
    }
    if (!isCommittedLoopStation(value)) {
        throw new TypeError('Invalid committed Loop Station project data');
    }
    return value;
}
