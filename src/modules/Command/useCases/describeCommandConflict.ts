import { ACTION_LABELS } from './actionLabels';
import { humanizeActionType } from './humanizeActionType';

const COMMAND_CONFLICT_PREFIX = 'Action conflicts with current project state: ';
const MACHINE_CODE_REASON = /^[a-z0-9]+(?:-[a-z0-9]+)+$/u;
const CONFLICT_WITH_DETAIL = /^([A-Za-z][A-Za-z0-9_]*): ([\s\S]*)$/u;
const BARE_CONFLICT = /^([A-Za-z][A-Za-z0-9_]*)(; [\s\S]+)?$/u;
const ABORT_SUFFIX = /; (?:runtime compensation failed|abort rollback failed): [\s\S]*$/u;
const COMPENSATION_ACTION_PATTERNS: readonly [RegExp, string][] = [
    [/No inverse action available for ([A-Za-z][A-Za-z0-9_]*)/gu, 'No inverse action available for '],
    [
        /No registered handler for inverse action: ([A-Za-z][A-Za-z0-9_]*)/gu,
        'No registered handler for inverse action: ',
    ],
    [/Runtime compensation did not apply for ([A-Za-z][A-Za-z0-9_]*)/gu, 'Runtime compensation did not apply for '],
];

function labelForAction(actionType: string): string {
    const label = Object.hasOwn(ACTION_LABELS, actionType) ? ACTION_LABELS[actionType] : undefined;
    return label ?? humanizeActionType(actionType);
}

function sanitizeAbortSuffix(suffix: string): string {
    let result = suffix;
    for (const [pattern, prefix] of COMPENSATION_ACTION_PATTERNS) {
        result = result.replace(pattern, (_match, name: string) => `${prefix}${labelForAction(name)}`);
    }
    return result;
}

/** The owner's own reason, when it gives one, so the musician reads why rather than the operation name. */
export function describeCommandConflict(
    actionType: string,
    refusal: string | null | undefined,
    fallback: 'truthy' | 'null-only' = 'truthy'
): string {
    const conflict = `${COMMAND_CONFLICT_PREFIX}${actionType}`;
    if (fallback === 'null-only') {
        if (refusal === null || refusal === undefined) {
            return conflict;
        }
        return `${conflict}: ${refusal}`;
    }
    if (!refusal) {
        return conflict;
    }
    return `${conflict}: ${refusal}`;
}

/** Rewrite an internal command-conflict string into plain words for user-facing surfaces. */
export function formatCommandConflictForUser(reason: string): string {
    if (!reason.startsWith(COMMAND_CONFLICT_PREFIX)) {
        return reason;
    }
    const rest = reason.slice(COMMAND_CONFLICT_PREFIX.length);
    const suffixMatch = ABORT_SUFFIX.exec(rest);
    const body = suffixMatch ? rest.slice(0, suffixMatch.index) : rest;
    const suffix = suffixMatch ? sanitizeAbortSuffix(suffixMatch[0]) : '';
    const detailMatch = CONFLICT_WITH_DETAIL.exec(body);
    if (detailMatch) {
        const [, actionType, rawDetail] = detailMatch;
        if (actionType && rawDetail !== undefined) {
            const detail = rawDetail.trim();
            if (detail && !MACHINE_CODE_REASON.test(detail)) {
                return `${detail}${suffix}`;
            }
            return `${labelForAction(actionType)} conflicts with the current project state${suffix || '.'}`;
        }
    }
    const bareMatch = BARE_CONFLICT.exec(body);
    if (bareMatch) {
        const [, actionType, rawSuffix] = bareMatch;
        if (actionType) {
            const combinedSuffix = suffix || (rawSuffix ? sanitizeAbortSuffix(rawSuffix) : '');
            return `${labelForAction(actionType)} conflicts with the current project state${combinedSuffix || '.'}`;
        }
    }
    return reason;
}
