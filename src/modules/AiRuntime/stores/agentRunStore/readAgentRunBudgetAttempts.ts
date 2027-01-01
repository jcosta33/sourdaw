import { isRecord, readCollection, readString } from './readPrimitives';

import type { AgentRunBudgetAttempt } from '../../models/AgentRun';

function readFiniteNumber(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }
    return value;
}

function readBudgetAttempt(value: unknown): AgentRunBudgetAttempt | null {
    if (!isRecord(value)) {
        return null;
    }
    const attemptId = readString(value.attemptId);
    const category = readString(value.category);
    const reserved = readFiniteNumber(value.reserved);
    const actual = readFiniteNumber(value.actual);
    const provenance = (['provider-reported', 'versioned-estimate', 'unavailable'] as const).find(
        (candidate) => candidate === value.provenance
    );
    let estimateMethod: AgentRunBudgetAttempt['estimateMethod'] | null = undefined;
    if (value.estimateMethod !== undefined) {
        estimateMethod =
            value.estimateMethod === 'compiled-provider-request-utf8-byte-token-ceiling-v1'
                ? 'compiled-provider-request-utf8-byte-token-ceiling-v1'
                : null;
    }
    if (attemptId === null) {
        return null;
    }
    if (category === null) {
        return null;
    }
    if (reserved === null) {
        return null;
    }
    if (actual === null) {
        return null;
    }
    if (provenance === undefined) {
        return null;
    }
    if (estimateMethod === null) {
        return null;
    }
    if (typeof value.final !== 'boolean') {
        return null;
    }
    const estimateMethodFields: Pick<AgentRunBudgetAttempt, 'estimateMethod'> = {};
    if (estimateMethod !== undefined) {
        estimateMethodFields.estimateMethod = estimateMethod;
    }
    const attempt: AgentRunBudgetAttempt = {
        attemptId,
        category,
        reserved,
        actual,
        provenance,
        ...estimateMethodFields,
        final: value.final,
    };
    return attempt;
}

export function readBudgetAttempts(value: unknown): AgentRunBudgetAttempt[] | null {
    if (value === undefined) {
        return [];
    }
    return readCollection(value, readBudgetAttempt);
}
