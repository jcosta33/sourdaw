import { isRecord } from './structuralEquality';

export type CommittedLoopLayer = {
    id: string;
    layerIndex: number;
    recordedAt: string;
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

function hasValidLegacyLayerFields(value: Record<string, unknown>): boolean {
    if (Object.hasOwn(value, 'muted') && typeof value.muted !== 'boolean') {
        return false;
    }
    if (Object.hasOwn(value, 'volume') && !isUnitGain(value.volume)) {
        return false;
    }
    return true;
}

function hasValidLegacyFadeBeats(pad: Record<string, unknown>): boolean {
    return !Object.hasOwn(pad, 'fadeBeats') || isNonnegativeNumber(pad.fadeBeats);
}

function isCommittedLoopLayer(value: unknown, index: number): value is CommittedLoopLayer {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, LAYER_KEYS) &&
        isId(value.id) &&
        value.layerIndex === index &&
        typeof value.recordedAt === 'string' &&
        Number.isFinite(Date.parse(value.recordedAt)) &&
        hasValidLegacyLayerFields(value) &&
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
        hasValidLegacyFadeBeats(pad)
    );
}

function normalizeCommittedLoopLayer({
    id,
    layerIndex,
    recordedAt,
    mixedOverdub,
}: CommittedLoopLayer): CommittedLoopLayer {
    const normalized: CommittedLoopLayer = {
        id,
        layerIndex,
        recordedAt,
    };
    if (mixedOverdub === true) {
        normalized.mixedOverdub = true;
    }
    return normalized;
}

function normalizeCommittedLoopSlot({
    id,
    trackId,
    row,
    column,
    lengthBeats,
    recordedBeatsPerBar,
    audioBufferId,
    layers,
    volume,
    quantize,
}: CommittedLoopSlot): CommittedLoopSlot {
    const normalized: CommittedLoopSlot = {
        id,
        trackId,
        row,
        column,
        lengthBeats,
        audioBufferId,
        layers: layers.map(normalizeCommittedLoopLayer),
        volume,
        quantize,
    };
    if (recordedBeatsPerBar !== undefined) {
        normalized.recordedBeatsPerBar = recordedBeatsPerBar;
    }
    return normalized;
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

export function readCommittedLoopSlot(value: unknown): CommittedLoopSlot {
    if (!isCommittedLoopSlot(value)) {
        throw new TypeError('Invalid committed Loop Station slot data');
    }
    return normalizeCommittedLoopSlot(value);
}

export function readCommittedLoopStation(value: unknown): CommittedLoopStation {
    if (value === undefined) {
        return { slots: [] };
    }
    if (!isCommittedLoopStation(value)) {
        throw new TypeError('Invalid committed Loop Station project data');
    }
    return { slots: value.slots.map(normalizeCommittedLoopSlot) };
}

function discardRetiredLoopLayerRawFields(layer: unknown): unknown {
    if (!isRecord(layer)) {
        return layer;
    }
    const dropMuted = Object.hasOwn(layer, 'muted') && typeof layer.muted === 'boolean';
    const dropVolume = Object.hasOwn(layer, 'volume') && isUnitGain(layer.volume);
    if (!dropMuted && !dropVolume) {
        return layer;
    }
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(layer)) {
        if ((key === 'muted' && dropMuted) || (key === 'volume' && dropVolume)) {
            continue;
        }
        next[key] = value;
    }
    return next;
}

function discardRetiredLoopLayersRawFields(layers: unknown): unknown[] | undefined {
    if (!Array.isArray(layers)) {
        return undefined;
    }
    let changed = false;
    const mapped: unknown[] = [];
    for (const layer of layers) {
        const cleaned = discardRetiredLoopLayerRawFields(layer);
        if (cleaned !== layer) {
            changed = true;
        }
        mapped.push(cleaned);
    }
    return changed ? mapped : undefined;
}

function discardRetiredLoopSlotRawFields(slot: unknown): unknown {
    if (!isRecord(slot)) {
        return slot;
    }
    const dropFadeBeats = Object.hasOwn(slot, 'fadeBeats') && isNonnegativeNumber(slot.fadeBeats);
    const nextLayers = discardRetiredLoopLayersRawFields(slot.layers);
    if (!dropFadeBeats && nextLayers === undefined) {
        return slot;
    }
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(slot)) {
        if (key === 'fadeBeats' && dropFadeBeats) {
            continue;
        }
        next[key] = key === 'layers' && nextLayers !== undefined ? nextLayers : value;
    }
    return next;
}

export function discardRetiredLoopStationRawFields(raw: unknown): unknown {
    if (!isRecord(raw) || !Array.isArray(raw.slots)) {
        return raw;
    }
    let changed = false;
    const slots: unknown[] = [];
    for (const slot of raw.slots) {
        const cleaned = discardRetiredLoopSlotRawFields(slot);
        if (cleaned !== slot) {
            changed = true;
        }
        slots.push(cleaned);
    }
    return changed ? { ...raw, slots } : raw;
}
