import { describeLinearCeilingRefusal, resolveLevelArgument } from '#/utils/audioLevelLaw';
import {
    LEVEL_PAYLOAD_FIELDS,
    MAX_LEVEL_DELTA_DB,
    statesLevelOnce,
    type LevelPayloadActionType,
    type LevelPayloadFields,
} from '#/utils/levelPayloadFields';

import { type RuntimeAction, type RuntimeActionType } from '../models/RuntimeAction';

const MAX_DELTA_REFUSAL_FRACTION_DIGITS = 3;

function isLevelPayloadActionType(actionType: RuntimeActionType): actionType is LevelPayloadActionType {
    return Object.hasOwn(LEVEL_PAYLOAD_FIELDS, actionType);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refusalOf(resolution: ReturnType<typeof resolveLevelArgument>): string | null {
    return resolution.ok ? null : resolution.reason;
}

function describeDeltaBoundRefusal(deltaDb: number): string {
    const sign = deltaDb > 0 ? '+' : '-';
    const direction = deltaDb > 0 ? 'above' : 'below';
    const magnitude = Math.abs(deltaDb);

    for (let digits = 1; digits <= MAX_DELTA_REFUSAL_FRACTION_DIGITS; digits++) {
        const formatted = magnitude.toFixed(digits);
        if (Number(formatted) > MAX_LEVEL_DELTA_DB) {
            return `A relative change of ${sign}${formatted} dB exceeds the ±${MAX_LEVEL_DELTA_DB} dB limit on a single command.`;
        }
    }

    return `A relative change just ${direction} ${sign}${MAX_LEVEL_DELTA_DB} dB exceeds the ±${MAX_LEVEL_DELTA_DB} dB limit on a single command.`;
}

/**
 * Why the level law refuses a payload's level, in the law's own words. A linear value above its
 * control's maximum is named as above the ceiling, whatever decibels the law would admit for it.
 * A finite relative change beyond `±MAX_LEVEL_DELTA_DB` is refused with the single-command limit.
 * Another invalid field does not suppress the reason: an out-of-range level still returns it.
 * Returns `null` when the action has no level, states it twice or not at all, gives a non-finite
 * or non-numeric value, has a linear value at or below its maximum, has an in-range level, or has
 * a relative change within `±MAX_LEVEL_DELTA_DB`.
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
    const delta = payload.deltaDb;
    if (typeof delta === 'number' && Number.isFinite(delta) && Math.abs(delta) > MAX_LEVEL_DELTA_DB) {
        return describeDeltaBoundRefusal(delta);
    }
    return null;
}
