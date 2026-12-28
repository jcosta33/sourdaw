import { settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';

import { CURRENT_PROJECT_VERSION } from '../models/ProjectData';
import {
    MAX_SEMANTIC_QUERY_CURSOR_LENGTH,
    MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH,
    MAX_SEMANTIC_QUERY_REVISION_TOKEN_LENGTH,
    SEMANTIC_PROJECT_QUERY_SCHEMA,
    SEMANTIC_PROJECT_QUERY_SCHEMA_VERSION,
    SEMANTIC_PROJECT_QUERY_TYPES,
    type SemanticProjectIndexSnapshot,
    type SemanticProjectQueryInput,
    type SemanticProjectQueryReceipt,
} from '../models/SemanticProjectQuery';

import { parseSemanticProjectQueryInput } from './parseSemanticProjectQueryInput';
import { readYeastProcessorQueryItemById } from './readYeastProcessorQueryItemById';
import { readYeastProcessorQueryItems } from './readYeastProcessorQueryItems';
import { semanticProjectIndex } from './semanticProjectIndex';
import { semanticProjectQueryBounding } from './semanticProjectQueryBounding';
import { semanticProjectQueryItems, type RetainedSemanticSnapshot } from './semanticProjectQueryItems';
import { semanticProjectQueryPaging } from './semanticProjectQueryPaging';

const MAX_RETAINED_DIFF_REVISIONS = 32;

const retainedSnapshots = new Map<string, RetainedSemanticSnapshot>();
let retainedProjectId: string | null = null;
let retainedDocumentIdentityEpoch: number | null = null;

const { getSemanticProjectId, selectItems } = semanticProjectQueryItems;

function assertSemanticProjectQueryInput(input: SemanticProjectQueryInput): void {
    if (input.type === 'musical-content' && parseSemanticProjectQueryInput(input).status !== 'valid') {
        throw new Error('Invalid musical content query');
    }
    if (!SEMANTIC_PROJECT_QUERY_TYPES.includes(input.type)) {
        throw new Error('Unsupported semantic project query type');
    }
    if (input.page?.cursor !== undefined && typeof input.page.cursor !== 'string') {
        throw new Error('Semantic query cursor must be a string');
    }
    if (input.page?.cursor && input.page.cursor.length > MAX_SEMANTIC_QUERY_CURSOR_LENGTH) {
        throw new Error('Semantic query cursor is too long');
    }
    if (input.sinceRevision !== undefined && input.sinceRevision.length > MAX_SEMANTIC_QUERY_REVISION_TOKEN_LENGTH) {
        throw new Error('Semantic query revision token is too long');
    }
    const filters = input.filters;
    if (!filters) {
        return;
    }
    const finiteValues = [
        ['startBeat', filters.startBeat],
        ['endBeat', filters.endBeat],
        ['minInferredConfidence', filters.minInferredConfidence],
    ] as const;
    for (const [name, value] of finiteValues) {
        if (value !== undefined && !Number.isFinite(value)) {
            throw new Error(`Semantic query filter ${name} must be finite`);
        }
    }
    if (filters.startBeat !== undefined && filters.endBeat !== undefined && filters.endBeat <= filters.startBeat) {
        throw new Error('Semantic query range must have positive duration');
    }
    if (
        filters.minInferredConfidence !== undefined &&
        (filters.minInferredConfidence < 0 || filters.minInferredConfidence > 1)
    ) {
        throw new Error('Semantic query confidence must be between 0 and 1');
    }
    for (const value of Object.values(filters)) {
        if (typeof value === 'string' && value.length > MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH) {
            throw new Error('Semantic query text filter is too long');
        }
    }
}

function rememberSnapshot(snapshot: SemanticProjectIndexSnapshot): void {
    const retained: RetainedSemanticSnapshot = new Map();
    for (const entity of snapshot.entities) {
        retained.set(`${entity.kind}:${entity.id}`, { item: entity, signature: entity.signature });
    }
    retainedSnapshots.delete(snapshot.revisionToken);
    retainedSnapshots.set(snapshot.revisionToken, retained);
    while (retainedSnapshots.size > MAX_RETAINED_DIFF_REVISIONS) {
        const oldest = retainedSnapshots.keys().next().value;
        if (typeof oldest !== 'string') {
            break;
        }
        retainedSnapshots.delete(oldest);
    }
}

function resetRetentionForProject(snapshot: SemanticProjectIndexSnapshot): void {
    const projectId = getSemanticProjectId();
    if (retainedProjectId === projectId && retainedDocumentIdentityEpoch === snapshot.revision.documentIdentityEpoch) {
        return;
    }
    retainedSnapshots.clear();
    retainedProjectId = projectId;
    retainedDocumentIdentityEpoch = snapshot.revision.documentIdentityEpoch;
}

function readScopedYeastCursorProjection(
    input: SemanticProjectQueryInput,
    snapshot: SemanticProjectIndexSnapshot,
    warnings: string[]
) {
    let scopedItems = null;
    if (input.type === 'object' && input.filters?.kind === 'yeast-processor') {
        scopedItems = readYeastProcessorQueryItems(input.filters, warnings, snapshot);
        if (scopedItems.length === 0 && input.filters.stableId) {
            scopedItems = readYeastProcessorQueryItemById(input.filters, warnings, snapshot);
        }
    }
    let cursorRevision = input.type === 'musical-content' ? input.expectedRevision : snapshot.revisionToken;
    if (cursorRevision === undefined) {
        throw new Error('Musical content revision is unavailable');
    }
    if (scopedItems !== null) {
        const publicRows = scopedItems.map((item) => semanticProjectQueryBounding.boundQueryItem(item, []));
        cursorRevision = JSON.stringify([cursorRevision, publicRows]);
    }
    return { scopedItems, cursorRevision };
}

export function querySemanticProject(input: SemanticProjectQueryInput): SemanticProjectQueryReceipt {
    assertSemanticProjectQueryInput(input);
    if (input.type === 'musical-content') {
        settlePendingProjectWritesAndCaptureRevision();
    }
    const snapshot = semanticProjectIndex.read();
    resetRetentionForProject(snapshot);
    const warnings: string[] = [];
    const { scopedItems, cursorRevision } = readScopedYeastCursorProjection(input, snapshot, warnings);
    const page = semanticProjectQueryPaging.getPage(input, cursorRevision);
    let items = scopedItems ?? selectItems(input, snapshot, warnings, retainedSnapshots);
    if (scopedItems === null && input.type === 'object' && items.length === 0 && input.filters?.stableId) {
        items = readYeastProcessorQueryItemById(input.filters, warnings, snapshot);
    }
    const pagedItems = items
        .slice(page.offset, page.offset + page.limit)
        .map((item) => semanticProjectQueryBounding.boundQueryItem(item, warnings));
    const nextOffset = page.offset + page.limit;
    const nextCursor =
        nextOffset < items.length
            ? `v1.${semanticProjectQueryPaging.queryFingerprint(input, cursorRevision)}.${String(nextOffset)}`
            : null;
    rememberSnapshot(snapshot);
    return {
        schema: SEMANTIC_PROJECT_QUERY_SCHEMA,
        schemaVersion: SEMANTIC_PROJECT_QUERY_SCHEMA_VERSION,
        projectId: getSemanticProjectId(),
        projectSchemaVersion: CURRENT_PROJECT_VERSION,
        revision: semanticProjectQueryBounding.boundRevision(snapshot.revision, warnings),
        revisionToken: snapshot.revisionToken,
        queryType: input.type,
        page: {
            offset: page.offset,
            limit: page.limit,
            total: items.length,
        },
        items: pagedItems,
        nextCursor,
        warnings,
    };
}
