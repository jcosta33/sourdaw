import { resolveLevelFields, TRACK_FADER_LAW } from '#/utils/audioLevelLaw';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { MAX_MASTER_GAIN } from '../../stores/transportStore';

const SET_MASTER_GAIN_ALLOWED_KEYS = new Set(['gain', 'gainDb', 'deltaDb', 'expectedPercent']);

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isMasterGainPercent(value: unknown): value is number {
    return isFiniteNumber(value) && value >= 0 && value <= MAX_MASTER_GAIN;
}

export function isRestoreMasterGainPayload(
    payload: unknown
): payload is { expectedPercent: number; replacementPercent: number } {
    return (
        isRecord(payload) &&
        Object.keys(payload).length === 2 &&
        Object.hasOwn(payload, 'expectedPercent') &&
        Object.hasOwn(payload, 'replacementPercent') &&
        isMasterGainPercent(payload.expectedPercent) &&
        isMasterGainPercent(payload.replacementPercent) &&
        payload.expectedPercent !== payload.replacementPercent
    );
}

function extractRestoreMasterGainPair(entry: HandlerSessionActionEntry): { before: number; after: number } | null {
    const { inverseAction, redoAction } = entry;
    if (
        inverseAction?.type !== 'restoreMasterGain' ||
        redoAction?.type !== 'restoreMasterGain' ||
        !isRestoreMasterGainPayload(inverseAction.payload) ||
        !isRestoreMasterGainPayload(redoAction.payload)
    ) {
        return null;
    }
    const before = inverseAction.payload.replacementPercent;
    const after = inverseAction.payload.expectedPercent;
    if (redoAction.payload.expectedPercent !== before || redoAction.payload.replacementPercent !== after) {
        return null;
    }
    return { before, after };
}

function hasValidOptionalFiniteField(payload: Record<string, unknown>, key: string): boolean {
    const value = payload[key];
    return value === undefined || isFiniteNumber(value);
}

function readOptionalNumber(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

function isValidSetMasterGainPayload(payload: unknown): payload is Record<string, unknown> {
    if (
        !isRecord(payload) ||
        !Object.keys(payload).every((key) => SET_MASTER_GAIN_ALLOWED_KEYS.has(key)) ||
        !hasValidOptionalFiniteField(payload, 'gain') ||
        !hasValidOptionalFiniteField(payload, 'gainDb') ||
        !hasValidOptionalFiniteField(payload, 'deltaDb')
    ) {
        return false;
    }
    return payload.expectedPercent === undefined || isMasterGainPercent(payload.expectedPercent);
}

export function isSetMasterGainSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action } = entry;
    if (action.type !== 'setMasterGain' || !isValidSetMasterGainPayload(action.payload)) {
        return false;
    }
    const pair = extractRestoreMasterGainPair(entry);
    if (!pair) {
        return false;
    }
    if (action.payload.expectedPercent !== undefined && action.payload.expectedPercent !== pair.before) {
        return false;
    }
    const resolved = resolveLevelFields(
        {
            linear: readOptionalNumber(action.payload.gain),
            absoluteDb: readOptionalNumber(action.payload.gainDb),
            deltaDb: readOptionalNumber(action.payload.deltaDb),
        },
        pair.before / 100,
        TRACK_FADER_LAW
    );
    return resolved.ok && resolved.linear * 100 === pair.after;
}
