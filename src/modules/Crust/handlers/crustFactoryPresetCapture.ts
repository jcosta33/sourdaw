import { clampDeviceParameterValue } from '#/modules/Arrangement/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type CrustFactoryPresetAction, type CrustFactoryPresetMetadata } from '../events/crustAppActions';
import { isCrustStreamingPreset } from '../models/CrustPatch';
import { CRUST_PRESET_PARAMETER_ORDER } from '../models/CrustPresetParameterOrder';
import { encodeCrustPresetParameters } from '../useCases/crustParamBridge/encodeCrustPresetParameters';
import { getCrustFactoryPreset } from '../useCases/crustPresets';

type Payload = CrustFactoryPresetAction['payload'];

function presentString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function isPresetFootprint(value: unknown): value is Payload['before'] {
    return (
        isRecord(value) &&
        Object.keys(value).length === CRUST_PRESET_PARAMETER_ORDER.length &&
        CRUST_PRESET_PARAMETER_ORDER.every((key) => {
            const parameter = value[key];
            return (
                Object.hasOwn(value, key) &&
                (parameter === null ||
                    (typeof parameter === 'number' &&
                        Number.isFinite(parameter) &&
                        clampDeviceParameterValue({ deviceType: 'crust', paramId: key, value: parameter }) ===
                            parameter))
            );
        })
    );
}

function isCrustFactoryPresetMetadata(value: unknown): value is CrustFactoryPresetMetadata {
    if (!isRecord(value) || Object.keys(value).length !== 2) {
        return false;
    }
    if (!Object.hasOwn(value, 'presetName') || !Object.hasOwn(value, 'streamingPreset')) {
        return false;
    }
    const { presetName, streamingPreset } = value;
    const validName = presetName === null || presentString(presetName);
    const validTarget = streamingPreset === null || isCrustStreamingPreset(streamingPreset);
    return validName && validTarget;
}

function matchesFactoryPreset(
    presetId: string,
    parameters: Payload['after'],
    metadata?: CrustFactoryPresetMetadata
): boolean {
    const preset = getCrustFactoryPreset(presetId);
    if (preset === undefined || !valuesEqual(encodeCrustPresetParameters(preset.patch), parameters)) {
        return false;
    }
    if (metadata === undefined) {
        return true;
    }
    return metadata.presetName === preset.patch.name && metadata.streamingPreset === preset.patch.streamingPreset;
}

function namesUniqueOwner(deviceIds: unknown, deviceId: string): boolean {
    return (
        Array.isArray(deviceIds) &&
        Array.from(deviceIds).every(presentString) &&
        new Set(deviceIds).size === deviceIds.length &&
        deviceIds.includes(deviceId)
    );
}

export function validCrustFactoryPresetCapture(payload: unknown): payload is Payload {
    if (!isRecord(payload)) {
        return false;
    }
    const keys = Object.keys(payload);
    const hasBeforeMeta = Object.hasOwn(payload, 'beforeMetadata');
    const hasAfterMeta = Object.hasOwn(payload, 'afterMetadata');
    const metadataPresent = hasBeforeMeta && hasAfterMeta;
    if (hasBeforeMeta !== hasAfterMeta) {
        return false;
    }
    if (keys.length !== (metadataPresent ? 10 : 8)) {
        return false;
    }
    let beforeMeta: CrustFactoryPresetMetadata | undefined;
    let afterMeta: CrustFactoryPresetMetadata | undefined;
    if (metadataPresent) {
        const candidateBefore = payload.beforeMetadata;
        const candidateAfter = payload.afterMetadata;
        if (!isCrustFactoryPresetMetadata(candidateBefore) || !isCrustFactoryPresetMetadata(candidateAfter)) {
            return false;
        }
        beforeMeta = candidateBefore;
        afterMeta = candidateAfter;
    }
    return (
        presentString(payload.deviceId) &&
        presentString(payload.trackId) &&
        presentString(payload.trackObjectId) &&
        presentString(payload.deviceObjectId) &&
        presentString(payload.presetId) &&
        namesUniqueOwner(payload.deviceIds, payload.deviceId) &&
        isPresetFootprint(payload.before) &&
        isPresetFootprint(payload.after) &&
        (matchesFactoryPreset(payload.presetId, payload.after, afterMeta) ||
            matchesFactoryPreset(payload.presetId, payload.before, beforeMeta))
    );
}

export function invertCrustFactoryPresetAction(action: CrustFactoryPresetAction): CrustFactoryPresetAction {
    const { before, after, beforeMetadata, afterMetadata } = action.payload;
    const invertedPayload: Payload =
        beforeMetadata !== undefined && afterMetadata !== undefined
            ? {
                  ...action.payload,
                  before: after,
                  after: before,
                  beforeMetadata: afterMetadata,
                  afterMetadata: beforeMetadata,
              }
            : { ...action.payload, before: after, after: before };
    return { type: action.type, payload: invertedPayload };
}

export function isCrustFactoryPresetSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setCrustFactoryPreset' || !validCrustFactoryPresetCapture(action.payload)) {
        return false;
    }
    const { before, after, beforeMetadata, afterMetadata, presetId } = action.payload;
    const metadataPresent = beforeMetadata !== undefined && afterMetadata !== undefined;
    const hasChange = !valuesEqual(before, after) || (metadataPresent && !valuesEqual(beforeMetadata, afterMetadata));
    return (
        matchesFactoryPreset(presetId, after, afterMetadata) &&
        hasChange &&
        valuesEqual(inverseAction, invertCrustFactoryPresetAction(action)) &&
        valuesEqual(redoAction, action)
    );
}
