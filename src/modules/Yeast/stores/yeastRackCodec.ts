import { PROCESSOR_TYPES } from '../models/ProcessorCatalog';
import { type YeastProcessorInfo } from '../models/YeastState';

/** Per-rack shape — unchanged from the slot this module shipped as v1. */
export const YEAST_RACK_SCHEMA_VERSION = 1;

export type MutableRecord = Record<string, unknown>;
// `order` is optional on the type because a v1 entity read from an existing
// document has none; every entity this module WRITES sets it.
export type YeastProcessorEntity = { deleted: boolean; value: YeastProcessorInfo; order?: number };
/** One device's rack — the exact shape the slot carried at slot schema v1. */
export type RackCrdtState = {
    schemaVersion: typeof YEAST_RACK_SCHEMA_VERSION;
    processors: Record<string, YeastProcessorEntity>;
};

export function isRecord(value: unknown): value is MutableRecord {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function compareEntityKeys(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

function normalizeProcessor(value: unknown): YeastProcessorInfo | null {
    if (
        !isRecord(value) ||
        typeof value.id !== 'string' ||
        typeof value.type !== 'string' ||
        typeof value.name !== 'string' ||
        typeof value.bypassed !== 'boolean'
    ) {
        return null;
    }
    const id = value.id.normalize('NFKC').trim();
    const type = PROCESSOR_TYPES.find((candidate) => candidate.type === value.type)?.type;
    if (!id || !type || value.name.trim().length === 0) {
        return null;
    }
    const processor: YeastProcessorInfo = {
        id,
        type,
        name: value.name,
        bypassed: value.bypassed,
    };
    if (isRecord(value.params)) {
        const params = Object.fromEntries(
            Object.entries(value.params).filter(
                (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])
            )
        );
        if (Object.keys(params).length > 0) {
            processor.params = params;
        }
    }
    return processor;
}

/**
 * Validate and de-duplicate, keeping each id's LAST occurrence but its FIRST
 * position — a `Map` never moves an existing key on re-`set`. Order here is
 * "whatever order the caller supplied it in", not a canonical one: callers
 * that need a specific order (a fresh encode, a decode from stored `order`
 * fields) impose it themselves. Resorting here unconditionally is what
 * silently discarded every reorder before this module tracked `order`.
 */
export function normalizeProcessors(values: unknown): YeastProcessorInfo[] {
    if (!Array.isArray(values)) {
        return [];
    }
    const processorsById = new Map<string, YeastProcessorInfo>();
    for (const value of values) {
        const processor = normalizeProcessor(value);
        if (processor) {
            processorsById.set(processor.id, processor);
        }
    }
    return [...processorsById.values()];
}

export function encodeRack(processors: readonly YeastProcessorInfo[]): RackCrdtState {
    return {
        schemaVersion: YEAST_RACK_SCHEMA_VERSION,
        processors: Object.fromEntries(
            normalizeProcessors(processors).map((processor, index) => {
                const cloned = structuredClone(processor);
                return [
                    processor.id,
                    {
                        deleted: false,
                        order: index,
                        // Empty `params` is CRDT presence, not a musician-facing value:
                        // later peers must insert into this map, not assign the field.
                        value: { ...cloned, params: cloned.params ?? {} },
                    },
                ];
            })
        ),
    };
}

/**
 * The processors a rack is brought to: normalized and deduplicated by id. Their iteration order IS the
 * target order — `normalizeProcessors` imposes none of its own.
 */
export function desiredProcessors(processors: readonly YeastProcessorInfo[]): YeastProcessorInfo[] {
    return [...new Map(normalizeProcessors(processors).map((processor) => [processor.id, processor])).values()];
}
