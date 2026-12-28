import { type SemanticProjectQueryFilters } from '../models/SemanticProjectQuery';

import { readYeastProcessorQueryItems } from './readYeastProcessorQueryItems';

/** Resolve only a canonical scoped row ID, without making Yeast part of general object listings. */
export function readYeastProcessorQueryItemById(filters: SemanticProjectQueryFilters, warnings: string[]) {
    if (!filters.stableId || (filters.kind !== undefined && filters.kind !== 'yeast-processor')) {
        return [];
    }
    let identity: unknown;
    try {
        identity = JSON.parse(filters.stableId);
    } catch {
        return [];
    }
    if (
        !Array.isArray(identity) ||
        identity.length !== 2 ||
        typeof identity[0] !== 'string' ||
        !identity[0] ||
        typeof identity[1] !== 'string' ||
        !identity[1] ||
        JSON.stringify(identity) !== filters.stableId ||
        (filters.parentId !== undefined && filters.parentId !== identity[0])
    ) {
        return [];
    }
    return readYeastProcessorQueryItems({ ...filters, kind: 'yeast-processor', parentId: identity[0] }, warnings);
}
