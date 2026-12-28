import {
    MAX_SEMANTIC_QUERY_PAGE_SIZE,
    SEMANTIC_PROJECT_QUERY_SCHEMA_VERSION,
    type SemanticProjectQueryInput,
} from '../models/SemanticProjectQuery';

const DEFAULT_PAGE_SIZE = 20;

function hashString(value: string): string {
    let hash = 2_166_136_261;
    for (const character of value) {
        hash ^= character.codePointAt(0) ?? 0;
        hash = Math.imul(hash, 16_777_619);
    }
    return (hash >>> 0).toString(36);
}

function queryFingerprint(input: SemanticProjectQueryInput, revisionToken: string): string {
    return hashString(
        JSON.stringify({
            schemaVersion: SEMANTIC_PROJECT_QUERY_SCHEMA_VERSION,
            revisionToken,
            type: input.type,
            filters: input.filters ?? null,
            sinceRevision: input.sinceRevision ?? null,
            expectedRevision: input.expectedRevision ?? null,
            selectionToken: input.selectionToken ?? null,
        })
    );
}

function pageLimit(input: SemanticProjectQueryInput): number {
    const limit = input.page?.limit ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEMANTIC_QUERY_PAGE_SIZE) {
        throw new Error(`Semantic query page limit must be between 1 and ${String(MAX_SEMANTIC_QUERY_PAGE_SIZE)}`);
    }
    return limit;
}

function pageCursorOffset(cursor: string, input: SemanticProjectQueryInput, revisionToken: string): number {
    const [version, fingerprint, offsetText, extra] = cursor.split('.');
    const offset = Number(offsetText);
    if (
        version !== 'v1' ||
        fingerprint !== queryFingerprint(input, revisionToken) ||
        extra !== undefined ||
        !Number.isInteger(offset) ||
        offset < 0
    ) {
        throw new Error('Invalid or stale semantic query cursor');
    }
    return offset;
}

function getPage(input: SemanticProjectQueryInput, revisionToken: string): { offset: number; limit: number } {
    const limit = pageLimit(input);
    const cursor = input.page?.cursor;
    if (!cursor) {
        return { offset: 0, limit };
    }
    return { offset: pageCursorOffset(cursor, input, revisionToken), limit };
}

export const semanticProjectQueryPaging = {
    hashString,
    queryFingerprint,
    getPage,
};
