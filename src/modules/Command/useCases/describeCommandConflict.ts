import { ACTION_LABELS } from './actionLabels';
import { humanizeActionType } from './humanizeActionType';

const COMMAND_CONFLICT_PREFIX = 'Action conflicts with current project state: ';
const MACHINE_CODE_REASON = /^[a-z0-9]+(?:-[a-z0-9]+)+$/u;
const CONFLICT_WITH_DETAIL = /^([A-Za-z][A-Za-z0-9_]*): ([\s\S]*)$/u;
const BARE_CONFLICT = /^([A-Za-z][A-Za-z0-9_]*)(; [\s\S]+)?$/u;

function labelForAction(actionType: string): string {
    const label = Object.hasOwn(ACTION_LABELS, actionType) ? ACTION_LABELS[actionType] : undefined;
    return label ?? humanizeActionType(actionType);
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
    const detailMatch = CONFLICT_WITH_DETAIL.exec(rest);
    if (detailMatch) {
        const [, actionType, rawDetail] = detailMatch;
        if (actionType && rawDetail !== undefined) {
            const detail = rawDetail.trim();
            if (detail && !MACHINE_CODE_REASON.test(detail)) {
                return detail;
            }
            return `${labelForAction(actionType)} conflicts with the current project state.`;
        }
    }
    const bareMatch = BARE_CONFLICT.exec(rest);
    if (bareMatch) {
        const [, actionType, rawSuffix] = bareMatch;
        if (actionType) {
            const suffix = rawSuffix ?? '';
            return `${labelForAction(actionType)} conflicts with the current project state${suffix || '.'}`;
        }
    }
    return reason;
}
