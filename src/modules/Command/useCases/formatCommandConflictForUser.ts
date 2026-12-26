import { ACTION_LABELS } from './actionLabels';
import { COMMAND_CONFLICT_PREFIX } from './describeCommandConflict';
import { humanizeActionType } from './humanizeActionType';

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

function formatDetailConflict(body: string, suffix: string): string | null {
    const detailMatch = CONFLICT_WITH_DETAIL.exec(body);
    if (!detailMatch) {
        return null;
    }
    const [, actionType, rawDetail] = detailMatch;
    if (!actionType || rawDetail === undefined) {
        return null;
    }
    const detail = rawDetail.trim();
    if (detail && !MACHINE_CODE_REASON.test(detail)) {
        return `${detail}${suffix}`;
    }
    return `${labelForAction(actionType)} conflicts with the current project state${suffix || '.'}`;
}

function formatBareConflict(body: string, suffix: string): string | null {
    const bareMatch = BARE_CONFLICT.exec(body);
    if (!bareMatch) {
        return null;
    }
    const [, actionType, rawSuffix] = bareMatch;
    if (!actionType) {
        return null;
    }
    const combinedSuffix = suffix || (rawSuffix ? sanitizeAbortSuffix(rawSuffix) : '');
    return `${labelForAction(actionType)} conflicts with the current project state${combinedSuffix || '.'}`;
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
    return formatDetailConflict(body, suffix) ?? formatBareConflict(body, suffix) ?? reason;
}
