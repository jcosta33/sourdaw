import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { getDevicePatchOwnerIncarnation } from '#/modules/Arrangement/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { type CrustPatch } from '../../models/CrustPatch';

import { ALGORITHM_INDEX, paramBatcher } from './helpers';

export const CRUST_SWITCH_FIELDS = [
    'attackAuto',
    'releaseAuto',
    'truePeak',
    'satEnabled',
    'deltaListen',
    'unityGain',
    'scHpfEnabled',
] as const satisfies readonly (keyof CrustPatch)[];

export const CRUST_CHOICE_FIELDS = [
    'style',
    'algorithm',
    'satAlgorithm',
    'multiBand',
    'stereoMode',
    'dither',
] as const satisfies readonly (keyof CrustPatch)[];

function isCrustProjectedChoice(key: keyof CrustPatch): boolean {
    const fields: readonly (keyof CrustPatch)[] = [...CRUST_SWITCH_FIELDS, ...CRUST_CHOICE_FIELDS];
    return fields.includes(key);
}

type SavedField = { present: boolean; value: number | undefined };
type Preview = {
    trackId: string;
    deviceId: string;
    owner: NonNullable<ReturnType<typeof getDevicePatchOwnerIncarnation>>;
    root: string;
    project: ReturnType<typeof captureProjectTransitionAuthority>;
    fields: Map<string, { saved: SavedField; value: number }>;
    key: string;
};

const previews = new Map<string, Preview>();

function savedField(values: Record<string, number>, key: string): SavedField {
    return { present: Object.hasOwn(values, key), value: values[key] };
}

function currentValues(preview: Preview): Record<string, number> | undefined {
    if (!preview.project.isCurrent() || captureProjectRootIdentity() !== preview.root) {
        return undefined;
    }
    const target = resolveEligibleDeviceWriteTarget(preview.deviceId);
    if (target.status !== 'eligible' || target.trackId !== preview.trackId) {
        return undefined;
    }
    const device = trackStore.value?.tracks
        .find((track) => track.id === preview.trackId)
        ?.devices.find((candidate) => candidate.id === preview.deviceId);
    const owner = getDevicePatchOwnerIncarnation({ trackId: preview.trackId, deviceId: preview.deviceId });
    if (
        device?.type !== 'crust' ||
        owner?.trackObjectId !== preview.owner.trackObjectId ||
        owner.deviceObjectId !== preview.owner.deviceObjectId
    ) {
        return undefined;
    }
    return device.parameterValues;
}

function fieldIsCurrent(values: Record<string, number>, key: string, saved: SavedField): boolean {
    return Object.hasOwn(values, key) === saved.present && Object.is(values[key], saved.value);
}

function retire(compositeKey: string): void {
    previews.delete(compositeKey);
    paramBatcher.cancel(compositeKey);
}

function currentFields(preview: Preview): Map<string, number> | undefined {
    const values = currentValues(preview);
    const primary = preview.fields.get(preview.key);
    if (!values || !primary || !fieldIsCurrent(values, preview.key, primary.saved)) {
        return undefined;
    }
    const fields = new Map<string, number>();
    for (const [key, field] of preview.fields) {
        if (fieldIsCurrent(values, key, field.saved)) {
            fields.set(key, field.value);
        }
    }
    return fields;
}

function captureCrustChoicePreview(
    deviceId: string,
    key: string,
    value: number,
    derivedAlgorithm?: number
): boolean {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return false;
    }
    const device = trackStore.value?.tracks
        .find((track) => track.id === target.trackId)
        ?.devices.find((candidate) => candidate.id === deviceId);
    const owner = getDevicePatchOwnerIncarnation({ trackId: target.trackId, deviceId });
    if (device?.type !== 'crust' || !owner) {
        return false;
    }

    const fields = new Map<string, { saved: SavedField; value: number }>();
    fields.set(key, { saved: savedField(device.parameterValues, key), value });
    if (derivedAlgorithm !== undefined) {
        fields.set('algorithm', {
            saved: savedField(device.parameterValues, 'algorithm'),
            value: derivedAlgorithm,
        });
    }
    const compositeKey = `${deviceId}:${key}`;
    retireOverlappingPreviews(deviceId, compositeKey, fields);
    previews.set(compositeKey, {
        trackId: target.trackId,
        deviceId,
        owner,
        root: captureProjectRootIdentity(),
        project: captureProjectTransitionAuthority(),
        fields,
        key,
    });
    return true;
}

function retireOverlappingPreviews(
    deviceId: string,
    compositeKey: string,
    fields: ReadonlyMap<string, { saved: SavedField; value: number }>
): void {
    for (const [previousKey, previous] of previews) {
        if (previous.deviceId !== deviceId) {
            continue;
        }
        if (previousKey === compositeKey) {
            previews.delete(previousKey);
            continue;
        }
        for (const field of fields.keys()) {
            if (!previous.fields.has(field)) {
                continue;
            }
            if (previous.key === field) {
                retire(previousKey);
            } else {
                previous.fields.delete(field);
            }
        }
    }
}

function readCrustChoicePreviews(deviceId: string): Record<string, number> {
    const values: Record<string, number> = {};
    for (const [compositeKey, preview] of previews) {
        if (preview.deviceId !== deviceId) {
            continue;
        }
        const fields = currentFields(preview);
        if (!fields) {
            retire(compositeKey);
            continue;
        }
        for (const [key, value] of fields) {
            values[key] = value;
        }
    }
    return values;
}

function retireCrustChoicePreviews(deviceId: string): void {
    for (const [compositeKey, preview] of previews) {
        if (preview.deviceId === deviceId) {
            retire(compositeKey);
        }
    }
}

function takeCrustChoicePreview(deviceId: string, key: string): Map<string, number> | undefined {
    const compositeKey = `${deviceId}:${key}`;
    const preview = previews.get(compositeKey);
    if (!preview) {
        return undefined;
    }
    const fields = currentFields(preview);
    previews.delete(compositeKey);
    return fields;
}

function readEffectiveCrustAlgorithm(deviceId: string): number | undefined {
    const preview = readCrustChoicePreviews(deviceId).algorithm;
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return undefined;
    }
    const device = trackStore.value?.tracks
        .find((track) => track.id === target.trackId)
        ?.devices.find((candidate) => candidate.id === deviceId);
    const value = preview ?? device?.parameterValues.algorithm;
    const algorithms: readonly number[] = Object.values(ALGORITHM_INDEX);
    return typeof value === 'number' && algorithms.includes(value)
        ? value
        : undefined;
}

export const crustChoicePreviews = {
    isProjectedChoice: isCrustProjectedChoice,
    capture: captureCrustChoicePreview,
    read: readCrustChoicePreviews,
    retire: retireCrustChoicePreviews,
    take: takeCrustChoicePreview,
    readEffectiveAlgorithm: readEffectiveCrustAlgorithm,
};
