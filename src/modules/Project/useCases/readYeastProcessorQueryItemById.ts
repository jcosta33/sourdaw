import { type SemanticProjectIndexSnapshot, type SemanticProjectQueryFilters } from '../models/SemanticProjectQuery';

import { readYeastProcessorQueryItems } from './readYeastProcessorQueryItems';

function parseScopedIdentity(stableId: string): [string, string] | null {
    let identity: unknown;
    try {
        identity = JSON.parse(stableId);
    } catch {
        return null;
    }
    if (
        !Array.isArray(identity) ||
        identity.length !== 2 ||
        typeof identity[0] !== 'string' ||
        !identity[0] ||
        typeof identity[1] !== 'string' ||
        !identity[1] ||
        JSON.stringify(identity) !== stableId
    ) {
        return null;
    }
    return [identity[0], identity[1]];
}

/** Resolve only a canonical scoped row ID, without making Yeast part of general object listings. */
export function readYeastProcessorQueryItemById(
    filters: SemanticProjectQueryFilters,
    warnings: string[],
    snapshot: SemanticProjectIndexSnapshot
) {
    if (!filters.stableId || (filters.kind !== undefined && filters.kind !== 'yeast-processor')) {
        return [];
    }
    const identity = parseScopedIdentity(filters.stableId);
    if (!identity || (filters.parentId !== undefined && filters.parentId !== identity[0])) {
        return [];
    }
    return readYeastProcessorQueryItems(
        { ...filters, kind: 'yeast-processor', parentId: identity[0] },
        warnings,
        snapshot
    );
}
