import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { clampDeviceParameterValue } from '../../models/DeviceParameterLaw';
import { linkedDeviceParameterValues } from '../../models/LinkedParametersByDeviceType';
import {
    hasContradictoryLinkedWritePolicy,
    isLinkedParameterReplayFor,
    pinsTypeOfLinkedValues,
} from '../../models/LinkedParameterWrites';
import { sessionEntryAgreesOnAutomationRecordingPolicy } from '../automationRecordingPolicy';

type SetDeviceParameterAction = Extract<AppAction, { type: 'setDeviceParameter' }>;
type SetDeviceParameterPayload = SetDeviceParameterAction['payload'];

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasValidSkipLinkedParameters(payload: Readonly<{ skipLinkedParameters?: unknown }>): boolean {
    return payload.skipLinkedParameters === undefined || typeof payload.skipLinkedParameters === 'boolean';
}

function hasExecutionGuards(payload: SetDeviceParameterPayload): boolean {
    return (
        payload.expectedTrackId !== undefined ||
        payload.expectedDeviceType !== undefined ||
        payload.expectedDeviceIds !== undefined ||
        payload.expectedValue !== undefined ||
        payload.expectedValuePresent !== undefined ||
        payload.expectedTrackFrozen !== undefined ||
        payload.linkedValues !== undefined
    );
}

function hasGuardMetadata(payload: SetDeviceParameterPayload): boolean {
    return (
        hasExecutionGuards(payload) || payload.deleteParameter !== undefined || payload.skipLinkedParameters === true
    );
}

function isSelfConsistentPayload(payload: SetDeviceParameterPayload): boolean {
    if (!isNonEmptyString(payload.deviceId) || !isNonEmptyString(payload.paramId)) {
        return false;
    }
    if (!hasValidSkipLinkedParameters(payload) || hasContradictoryLinkedWritePolicy(payload)) {
        return false;
    }
    if (!Number.isFinite(payload.value)) {
        return false;
    }
    if (payload.expectedValue !== undefined && !Number.isFinite(payload.expectedValue)) {
        return false;
    }
    if (payload.expectedValuePresent === false && payload.expectedValue !== undefined) {
        return false;
    }
    if (payload.expectedDeviceIds !== undefined && !payload.expectedDeviceIds.includes(payload.deviceId)) {
        return false;
    }
    return true;
}

function sameDeviceIds(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
        return false;
    }
    return left.every((deviceId, index) => deviceId === right[index]);
}

function agreesOnOptionalGuard<Value>(forwardValue: Value | undefined, inverseValue: Value): boolean {
    return forwardValue === undefined || forwardValue === inverseValue;
}

function skipLinkedParametersAgrees(
    forward: SetDeviceParameterPayload,
    inverse: SetDeviceParameterPayload,
    redo: SetDeviceParameterPayload | undefined
): boolean {
    const skip = forward.skipLinkedParameters === true;
    return (
        (inverse.skipLinkedParameters === true) === skip &&
        (redo === undefined || (redo.skipLinkedParameters === true) === skip)
    );
}

function hasSameTarget(forward: SetDeviceParameterPayload, replay: SetDeviceParameterPayload): boolean {
    return replay.deviceId === forward.deviceId && replay.paramId === forward.paramId;
}

function sessionEntryAgreesOnValueUnit(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setDeviceParameter') {
        return false;
    }
    const forwardUnit = entry.action.payload.valueUnit;
    return [entry.inverseAction, entry.redoAction].every((replay) => {
        if (replay === null || replay === undefined) {
            return true;
        }
        return replay.type === 'setDeviceParameter' && replay.payload.valueUnit === forwardUnit;
    });
}

function hasCompleteInverseGuards(inverse: SetDeviceParameterPayload): boolean {
    if (!isNonEmptyString(inverse.expectedTrackId) || !isNonEmptyString(inverse.expectedDeviceType)) {
        return false;
    }
    if (
        !Array.isArray(inverse.expectedDeviceIds) ||
        !inverse.expectedDeviceIds.every(isNonEmptyString) ||
        new Set(inverse.expectedDeviceIds).size !== inverse.expectedDeviceIds.length ||
        !inverse.expectedDeviceIds.includes(inverse.deviceId)
    ) {
        return false;
    }
    if (inverse.expectedValuePresent !== true || typeof inverse.expectedValue !== 'number') {
        return false;
    }
    if (!Number.isFinite(inverse.expectedValue)) {
        return false;
    }
    return inverse.deleteParameter === undefined || inverse.deleteParameter === true;
}

function forwardExpectedValueAgreesWithInverse(
    forward: SetDeviceParameterPayload,
    inverse: SetDeviceParameterPayload
): boolean {
    if (
        forward.expectedValue !== undefined &&
        (inverse.deleteParameter === true || inverse.value !== forward.expectedValue)
    ) {
        return false;
    }
    if (forward.expectedValuePresent === false && inverse.deleteParameter !== true) {
        return false;
    }
    if (forward.expectedValuePresent === true && inverse.deleteParameter === true) {
        return false;
    }
    return true;
}

function forwardAgreesWithGuardedInverse(
    forward: SetDeviceParameterPayload,
    inverse: SetDeviceParameterPayload
): boolean {
    if (!agreesOnOptionalGuard(forward.expectedTrackId, inverse.expectedTrackId)) {
        return false;
    }
    if (!agreesOnOptionalGuard(forward.expectedDeviceType, inverse.expectedDeviceType)) {
        return false;
    }
    if (
        forward.expectedDeviceIds !== undefined &&
        !sameDeviceIds(forward.expectedDeviceIds, inverse.expectedDeviceIds)
    ) {
        return false;
    }
    if (!agreesOnOptionalGuard(forward.expectedTrackFrozen, inverse.expectedTrackFrozen)) {
        return false;
    }
    return forwardExpectedValueAgreesWithInverse(forward, inverse);
}

function redoAgreesWithGuardedInverse(
    inverse: SetDeviceParameterPayload,
    redo: SetDeviceParameterPayload,
    committedValue: number
): boolean {
    if (redo.deleteParameter !== undefined || redo.value !== committedValue) {
        return false;
    }
    if (
        redo.expectedTrackId !== inverse.expectedTrackId ||
        redo.expectedDeviceType !== inverse.expectedDeviceType ||
        !sameDeviceIds(redo.expectedDeviceIds, inverse.expectedDeviceIds) ||
        redo.expectedTrackFrozen !== inverse.expectedTrackFrozen
    ) {
        return false;
    }
    if (inverse.deleteParameter === true) {
        return redo.expectedValuePresent === false && redo.expectedValue === undefined;
    }
    return redo.expectedValuePresent === true && redo.expectedValue === inverse.value;
}

type LinkedValues = NonNullable<SetDeviceParameterPayload['linkedValues']>;

/** A forward write that says what it sets along names every such value, and removes none. */
function isForwardLinkedValues(deviceType: string, paramId: string, linkedValues: LinkedValues): boolean {
    if (!isLinkedParameterReplayFor(deviceType, paramId, linkedValues)) {
        return false;
    }
    return Object.keys(linkedDeviceParameterValues(deviceType, paramId, 0)).every((linkedId) => {
        const entry = linkedValues[linkedId];
        return entry !== undefined && (entry.value !== null || entry.expectedValue === null);
    });
}

/**
 * What the forward write leaves at a value it sets along that held `before`: what
 * it says, unless another writer had moved it, or else what its parameter derives.
 */
function linkedValueAfterForward({
    forward,
    deviceType,
    linkedId,
    derived,
    before,
}: {
    forward: SetDeviceParameterPayload;
    deviceType: string;
    linkedId: string;
    derived: number;
    before: number | null;
}): number | null {
    const said = forward.linkedValues?.[linkedId];
    if (said && said.expectedValue !== before) {
        return before;
    }
    const value = said ? said.value : derived;
    return value === null ? null : clampDeviceParameterValue({ deviceType, paramId: linkedId, value });
}

/**
 * The values set along, when the pair records them: the inverse restores what
 * was there and expects what the forward write left, and the redo mirrors it.
 * A pair recorded before these values existed carries none on either leg.
 */
function linkedReplaysAgree({
    forward,
    inverse,
    redo,
    deviceType,
    committedValue,
}: {
    forward: SetDeviceParameterPayload;
    inverse: SetDeviceParameterPayload;
    redo: SetDeviceParameterPayload | undefined;
    deviceType: string;
    committedValue: number;
}): boolean {
    const recorded = [inverse.linkedValues, redo?.linkedValues].filter((linkedValues) => linkedValues !== undefined);
    if (!recorded.every((linkedValues) => isLinkedParameterReplayFor(deviceType, forward.paramId, linkedValues))) {
        return false;
    }
    if (inverse.linkedValues === undefined) {
        return redo?.linkedValues === undefined;
    }
    const derived = Object.entries(linkedDeviceParameterValues(deviceType, forward.paramId, committedValue));
    const inverseEntries = Object.entries(inverse.linkedValues);
    if (derived.length === 0 || inverseEntries.length !== derived.length) {
        return false;
    }
    if (redo !== undefined && Object.keys(redo.linkedValues ?? {}).length !== derived.length) {
        return false;
    }
    return derived.every(([linkedId, value]) => {
        const restore = inverse.linkedValues?.[linkedId];
        if (!restore) {
            return false;
        }
        const written = linkedValueAfterForward({
            forward,
            deviceType,
            linkedId,
            derived: value,
            before: restore.value,
        });
        if (restore.expectedValue !== written) {
            return false;
        }
        if (redo === undefined) {
            return true;
        }
        const replay = redo.linkedValues?.[linkedId];
        return replay?.value === written && replay.expectedValue === restore.value;
    });
}

function validateLegacyEntry(forward: SetDeviceParameterPayload, redo: SetDeviceParameterPayload | undefined): boolean {
    if (hasExecutionGuards(forward) || forward.skipLinkedParameters === true) {
        return false;
    }
    if (redo === undefined) {
        return true;
    }
    if (hasGuardMetadata(redo)) {
        return false;
    }
    return redo.value === forward.value;
}

function validateGuardedEntry(
    forward: SetDeviceParameterPayload,
    inverse: SetDeviceParameterPayload,
    redo: SetDeviceParameterPayload | undefined
): boolean {
    if (!hasCompleteInverseGuards(inverse) || !forwardAgreesWithGuardedInverse(forward, inverse)) {
        return false;
    }
    const deviceType = inverse.expectedDeviceType;
    if (!isNonEmptyString(deviceType)) {
        return false;
    }
    const committedValue = clampDeviceParameterValue({
        deviceType,
        paramId: forward.paramId,
        value: forward.value,
    });
    if (inverse.expectedValue !== committedValue) {
        return false;
    }
    if (!skipLinkedParametersAgrees(forward, inverse, redo)) {
        return false;
    }
    if (forward.linkedValues && !isForwardLinkedValues(deviceType, forward.paramId, forward.linkedValues)) {
        return false;
    }
    if (!linkedReplaysAgree({ forward, inverse, redo, deviceType, committedValue })) {
        return false;
    }
    if (redo === undefined) {
        return true;
    }
    return redoAgreesWithGuardedInverse(inverse, redo, committedValue);
}

function extractValidRedoPayload(
    forward: SetDeviceParameterPayload,
    redoAction: AppAction | undefined
): { valid: true; payload: SetDeviceParameterPayload | undefined } | { valid: false } {
    if (redoAction === undefined) {
        return { valid: true, payload: undefined };
    }
    if (redoAction.type !== 'setDeviceParameter') {
        return { valid: false };
    }
    const { payload } = redoAction;
    if (
        payload.deleteParameter !== undefined ||
        !isSelfConsistentPayload(payload) ||
        !hasSameTarget(forward, payload)
    ) {
        return { valid: false };
    }
    return { valid: true, payload };
}

/** A forward write carries no removal, and pins the type of what it says it sets along. */
function isForwardPayload(payload: SetDeviceParameterPayload): boolean {
    return pinsTypeOfLinkedValues(payload) && payload.deleteParameter === undefined && isSelfConsistentPayload(payload);
}

/**
 * Validates that a persisted `setDeviceParameter` undo entry's forward,
 * inverse, and redo actions form a coherent replay pair without consulting
 * live store state.
 */
export function validateSetDeviceParameterSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setDeviceParameter') {
        return false;
    }
    if (!sessionEntryAgreesOnAutomationRecordingPolicy(entry) || !sessionEntryAgreesOnValueUnit(entry)) {
        return false;
    }
    const forward = entry.action.payload;
    if (!isForwardPayload(forward)) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined && forward.linkedValues === undefined;
    }
    if (entry.inverseAction.type !== 'setDeviceParameter') {
        return false;
    }
    const inverse = entry.inverseAction.payload;
    if (!isSelfConsistentPayload(inverse) || !hasSameTarget(forward, inverse)) {
        return false;
    }
    const redo = extractValidRedoPayload(forward, entry.redoAction);
    if (!redo.valid) {
        return false;
    }
    if (!hasGuardMetadata(inverse)) {
        return validateLegacyEntry(forward, redo.payload);
    }
    return validateGuardedEntry(forward, inverse, redo.payload);
}
