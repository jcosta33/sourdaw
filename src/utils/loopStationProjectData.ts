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
    recordedBeatsPerBar?: number | null;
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
    'recordedBeatsPerBar',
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

function hasValidRecordedBeatsPerBar(pad: Record<string, unknown>): boolean {
    if (!Object.hasOwn(pad, 'recordedBeatsPerBar')) {
        return true;
    }
    const value = pad.recordedBeatsPerBar;
    return value === null || (isNonnegativeNumber(value) && value !== 0);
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

function hasValidPadMetadata(pad: Record<string, unknown>): boolean {
    return (
        isId(pad.id) &&
        isId(pad.trackId) &&
        isIndex(pad.row) &&
        isIndex(pad.column) &&
        isNonnegativeNumber(pad.lengthBeats) &&
        pad.lengthBeats !== 0 &&
        hasValidRecordedBeatsPerBar(pad) &&
        isUnitGain(pad.volume) &&
        typeof pad.quantize === 'boolean' &&
        isNonnegativeNumber(pad.fadeBeats)
    );
}

function hasCommittedLoopLayerBinding({ audioBufferId, layers }: Record<string, unknown>): boolean {
    return (
        isId(audioBufferId) &&
        Array.isArray(layers) &&
        layers.length > 0 &&
        layers.every(isCommittedLoopLayer) &&
        layers.at(-1)?.id === audioBufferId
    );
}

export function isCommittedLoopSlot(value: unknown): value is CommittedLoopSlot {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, SLOT_KEYS) &&
        hasValidPadMetadata(value) &&
        hasCommittedLoopLayerBinding(value)
    );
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
