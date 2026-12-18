import { describeLinearCeilingRefusal, resolveLevelArgument } from '#/utils/audioLevelLaw';

import { type RuntimeAction, type RuntimeActionType } from '../models/RuntimeAction';

import {
    LEVEL_PAYLOAD_FIELDS,
    statesLevelOnce,
    type LevelPayloadActionType,
    type LevelPayloadFields,
} from './levelPayloadFields';

function isLevelPayloadActionType(actionType: RuntimeActionType): actionType is LevelPayloadActionType {
    return Object.hasOwn(LEVEL_PAYLOAD_FIELDS, actionType);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refusalOf(resolution: ReturnType<typeof resolveLevelArgument>): string | null {
    return resolution.ok ? null : resolution.reason;
}

/**
 * Why the level law refuses a payload's level, in the law's own words. A linear value above its
 * control's maximum is named as above the ceiling, whatever decibels the law would admit for it.
 * Another invalid field does
 * not suppress the reason: an out-of-range level still returns it. Returns `null` when the action
 * has no level, states it twice or not at all, gives a non-finite or non-numeric value, has a
 * linear value at or below its maximum, or has an in-range level.
 */
export function describeLevelRefusal(action: RuntimeAction): string | null {
    if (!isLevelPayloadActionType(action.type)) {
        return null;
    }
    const payload: unknown = action.payload;
    if (!isRecord(payload)) {
        return null;
    }
    const fields: LevelPayloadFields = LEVEL_PAYLOAD_FIELDS[action.type];
    if (!statesLevelOnce(payload, fields.linearKey, fields.absoluteKey)) {
        return null;
    }
    const linear = payload[fields.linearKey];
    const absolute = payload[fields.absoluteKey];
    if (typeof linear === 'number' && Number.isFinite(linear) && linear > fields.linearMax) {
        return describeLinearCeilingRefusal(linear, fields.law);
    }
    if (typeof absolute === 'number' && Number.isFinite(absolute)) {
        return refusalOf(resolveLevelArgument({ absoluteDb: absolute }, 1, fields.law));
    }
    return null;
}
