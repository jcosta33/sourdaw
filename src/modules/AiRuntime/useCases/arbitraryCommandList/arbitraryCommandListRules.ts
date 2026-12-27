import { canonicalJson } from '#/utils/canonicalDigest';

import { type SemanticCommandListItem, SEMANTIC_COMMAND_LIST_MAX_COMMANDS } from '../../models/SemanticCommandList';
import { type ToolCallResult } from '../../transformers/toolCallParser';

import { type RejectedCompilation } from './arbitraryCommandListTypes';

const MAX_QUOTED_REFERENCE_LENGTH = 64;

function isSafeId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function parseIdList(value: unknown, label: string): string[] | RejectedCompilation {
    if (!Array.isArray(value) || value.length > SEMANTIC_COMMAND_LIST_MAX_COMMANDS) {
        return { status: 'rejected', reason: `${label} must contain bounded stable IDs.` };
    }
    const ids: string[] = [];
    for (const entry of value) {
        if (!isSafeId(entry)) {
            return { status: 'rejected', reason: `${label} must contain bounded stable IDs.` };
        }
        if (ids.includes(entry)) {
            return { status: 'rejected', reason: `${label} contains duplicate stable IDs.` };
        }
        ids.push(entry);
    }
    return ids;
}

function dependsTransitivelyOn(
    item: SemanticCommandListItem,
    dependencyId: string,
    itemsById: ReadonlyMap<string, SemanticCommandListItem>
): boolean {
    const visited = new Set<string>();
    const pending: string[] = [];
    if (item.dependsOn !== undefined) {
        pending.push(...item.dependsOn);
    }
    while (pending.length > 0) {
        const candidateId = pending.pop();
        if (candidateId === undefined || visited.has(candidateId)) {
            continue;
        }
        if (candidateId === dependencyId) {
            return true;
        }
        visited.add(candidateId);
        const dependencyIds = itemsById.get(candidateId)?.dependsOn;
        if (dependencyIds !== undefined) {
            pending.push(...dependencyIds);
        }
    }
    return false;
}

function getCanonicalCommandIdentity(command: ToolCallResult): string {
    return canonicalJson(command);
}

export const arbitraryCommandListRules = {
    MAX_QUOTED_REFERENCE_LENGTH,
    isSafeId,
    parseIdList,
    dependsTransitivelyOn,
    getCanonicalCommandIdentity,
};
