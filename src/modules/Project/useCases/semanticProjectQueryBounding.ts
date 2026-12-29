import type { SemanticProjectRevision, SemanticQueryItem } from '../models/SemanticProjectQuery';

const MAX_NESTED_VALUES = 100;
export const MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH = 2_048;
const MAX_VALUE_DEPTH = 6;
const MAX_WARNINGS = 20;

function pushWarning(warnings: string[], warning: string): void {
    const boundedWarning = warning.slice(0, MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH);
    if (warnings.length >= MAX_WARNINGS || warnings.includes(boundedWarning)) {
        return;
    }
    warnings.push(boundedWarning);
}

function boundedValues<TValue>(values: readonly TValue[], label: string, warnings: string[]): TValue[] {
    if (values.length > MAX_NESTED_VALUES) {
        pushWarning(warnings, `${label} was truncated to ${String(MAX_NESTED_VALUES)} entries.`);
    }
    return values.slice(0, MAX_NESTED_VALUES);
}

function boundString(value: string, warnings: string[], path: string): string {
    if (value.length <= MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH) {
        return value;
    }
    pushWarning(warnings, `${path} text was truncated.`);
    return value.slice(0, MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH);
}

function boundNumber(value: number, warnings: string[], path: string): number | null {
    if (Number.isFinite(value)) {
        return value;
    }
    pushWarning(warnings, `${path} contained a non-finite number.`);
    return null;
}

function boundArray(value: readonly unknown[], warnings: string[], path: string, depth: number): unknown[] {
    const values = boundedValues(value, path, warnings);
    return values.map((item, index) => boundValue(item, warnings, `${path}[${String(index)}]`, depth + 1));
}

function boundObject(value: object, warnings: string[], path: string, depth: number): Record<string, unknown> {
    const entries = Object.entries(value);
    if (entries.length > MAX_NESTED_VALUES) {
        pushWarning(warnings, `${path} was truncated to ${String(MAX_NESTED_VALUES)} fields.`);
    }
    const bounded: Record<string, unknown> = {};
    for (const [key, item] of entries.slice(0, MAX_NESTED_VALUES)) {
        bounded[key] = boundValue(item, warnings, `${path}.${key}`, depth + 1);
    }
    return bounded;
}

function boundValue(value: unknown, warnings: string[], path: string, depth: number): unknown {
    if (typeof value === 'string') {
        return boundString(value, warnings, path);
    }
    if (typeof value === 'number') {
        return boundNumber(value, warnings, path);
    }
    if (value === null || typeof value === 'boolean' || value === undefined) {
        return value;
    }
    if (depth >= MAX_VALUE_DEPTH) {
        pushWarning(warnings, `${path} exceeded the semantic receipt depth limit.`);
        return null;
    }
    if (Array.isArray(value)) {
        return boundArray(value, warnings, path, depth);
    }
    if (typeof value !== 'object') {
        return null;
    }
    return boundObject(value, warnings, path, depth);
}

function boundQueryItem(item: SemanticQueryItem, warnings: string[]): SemanticQueryItem {
    const bounded: SemanticQueryItem = {
        id: String(boundValue(item.id, warnings, 'item.id', 0)),
        kind: String(boundValue(item.kind, warnings, 'item.kind', 0)),
    };
    for (const [key, value] of Object.entries(item)) {
        if (key === 'id' || key === 'kind') {
            continue;
        }
        bounded[key] = boundValue(value, warnings, `item.${key}`, 0);
    }
    return bounded;
}

function boundRevision(revision: SemanticProjectRevision, warnings: string[]): SemanticProjectRevision {
    return {
        documentIdentityEpoch: revision.documentIdentityEpoch,
        mutationEpoch: revision.mutationEpoch,
        documents: boundedValues(revision.documents, 'Automerge documents', warnings).map((document) => ({
            docId: document.docId.slice(0, MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH),
            heads: boundedValues(document.heads, `Automerge heads for ${document.docId}`, warnings).map((head) =>
                head.slice(0, MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH)
            ),
        })),
    };
}

export const semanticProjectQueryBounding = {
    pushWarning,
    boundedValues,
    boundValue,
    boundQueryItem,
    boundRevision,
};
