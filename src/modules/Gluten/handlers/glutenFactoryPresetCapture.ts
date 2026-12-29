import { clampDeviceParameterValue } from '#/modules/Arrangement/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type GlutenFactoryPresetAction, type GlutenFactoryPresetMetadata } from '../events/glutenAppActions';
import { GLUTEN_PRESET_PARAMETER_ORDER } from '../models/GlutenPresetParameterOrder';
import { getGlutenFactoryPreset } from '../useCases/getGlutenFactoryPreset';
import { encodeGlutenPresetParameters } from '../useCases/glutenParamBridge/encodeGlutenPresetParameters';

type Payload = GlutenFactoryPresetAction['payload'];

type PresetMetadataPair =
    | { status: 'none' }
    | { status: 'invalid' }
    | { status: 'ok'; before: GlutenFactoryPresetMetadata; after: GlutenFactoryPresetMetadata };

function presentString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function isPresetFootprint(value: unknown): value is Payload['before'] {
    return (
        isRecord(value) &&
        Object.keys(value).length === GLUTEN_PRESET_PARAMETER_ORDER.length &&
        GLUTEN_PRESET_PARAMETER_ORDER.every((key) => {
            const parameter = value[key];
            return (
                Object.hasOwn(value, key) &&
                (parameter === null ||
                    (typeof parameter === 'number' &&
                        Number.isFinite(parameter) &&
                        clampDeviceParameterValue({ deviceType: 'gluten', paramId: key, value: parameter }) ===
                            parameter))
            );
        })
    );
}

function isGlutenFactoryPresetMetadata(value: unknown): value is GlutenFactoryPresetMetadata {
    if (!isRecord(value) || Object.keys(value).length !== 1) {
        return false;
    }
    if (!Object.hasOwn(value, 'presetName')) {
        return false;
    }
    const { presetName } = value;
    return presetName === null || presentString(presetName);
}

function matchesFactoryPreset(
    presetId: string,
    parameters: Payload['after'],
    metadata?: GlutenFactoryPresetMetadata
): boolean {
    const preset = getGlutenFactoryPreset(presetId);
    if (preset === undefined || !valuesEqual(encodeGlutenPresetParameters(preset.patch), parameters)) {
        return false;
    }
    if (metadata === undefined) {
        return true;
    }
    return metadata.presetName === preset.patch.name;
}

function namesUniqueOwner(deviceIds: unknown, deviceId: string): boolean {
    return (
        Array.isArray(deviceIds) &&
        Array.from(deviceIds).every(presentString) &&
        new Set(deviceIds).size === deviceIds.length &&
        deviceIds.includes(deviceId)
    );
}

function parsePresetMetadataPair(payload: Record<string, unknown>): PresetMetadataPair {
    const hasBeforeMeta = Object.hasOwn(payload, 'beforeMetadata');
    const hasAfterMeta = Object.hasOwn(payload, 'afterMetadata');
    if (!hasBeforeMeta && !hasAfterMeta) {
        return { status: 'none' };
    }
    if (!hasBeforeMeta || !hasAfterMeta) {
        return { status: 'invalid' };
    }
    const candidateBefore = payload.beforeMetadata;
    const candidateAfter = payload.afterMetadata;
    if (!isGlutenFactoryPresetMetadata(candidateBefore) || !isGlutenFactoryPresetMetadata(candidateAfter)) {
        return { status: 'invalid' };
    }
    return { status: 'ok', before: candidateBefore, after: candidateAfter };
}

function hasValidCaptureIdentity(payload: Record<string, unknown>): boolean {
    return (
        presentString(payload.deviceId) &&
        presentString(payload.trackId) &&
        presentString(payload.presetId) &&
        namesUniqueOwner(payload.deviceIds, payload.deviceId)
    );
}

export function validGlutenFactoryPresetCapture(payload: unknown): payload is Payload {
    if (!isRecord(payload)) {
        return false;
    }
    const metadata = parsePresetMetadataPair(payload);
    if (metadata.status === 'invalid') {
        return false;
    }
    let expectedKeys = 6;
    if (metadata.status === 'ok') {
        expectedKeys = 8;
    }
    if (Object.keys(payload).length !== expectedKeys || !hasValidCaptureIdentity(payload)) {
        return false;
    }
    const { before, after, presetId } = payload;
    if (!isPresetFootprint(before) || !isPresetFootprint(after) || typeof presetId !== 'string') {
        return false;
    }
    let beforeMeta: GlutenFactoryPresetMetadata | undefined;
    let afterMeta: GlutenFactoryPresetMetadata | undefined;
    if (metadata.status === 'ok') {
        beforeMeta = metadata.before;
        afterMeta = metadata.after;
    }
    return matchesFactoryPreset(presetId, after, afterMeta) || matchesFactoryPreset(presetId, before, beforeMeta);
}

export function invertGlutenFactoryPresetAction(action: GlutenFactoryPresetAction): GlutenFactoryPresetAction {
    const { before, after, beforeMetadata, afterMetadata } = action.payload;
    if (beforeMetadata !== undefined && afterMetadata !== undefined) {
        return {
            type: action.type,
            payload: {
                ...action.payload,
                before: after,
                after: before,
                beforeMetadata: afterMetadata,
                afterMetadata: beforeMetadata,
            },
        };
    }
    return { type: action.type, payload: { ...action.payload, before: after, after: before } };
}

export function isGlutenFactoryPresetSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setGlutenFactoryPreset' || !validGlutenFactoryPresetCapture(action.payload)) {
        return false;
    }
    const { before, after, beforeMetadata, afterMetadata, presetId } = action.payload;
    const metadataPresent = beforeMetadata !== undefined && afterMetadata !== undefined;
    const hasChange = !valuesEqual(before, after) || (metadataPresent && !valuesEqual(beforeMetadata, afterMetadata));
    return (
        matchesFactoryPreset(presetId, after, afterMetadata) &&
        hasChange &&
        valuesEqual(inverseAction, invertGlutenFactoryPresetAction(action)) &&
        valuesEqual(redoAction, action)
    );
}
