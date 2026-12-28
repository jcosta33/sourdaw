import { trackStore } from '#/modules/Arrangement/stores';
import { clampDeviceParameterValue, derivedDeviceParameterValue } from '#/modules/Arrangement/useCases';

import { clampOversampling, DEFAULT_PATCH, type GlutenPatch } from '../../models/GlutenPatch';

import { DETECTION_INDEX, encodeGlutenValue, STEREO_MODE_INDEX, STYLE_INDEX, TOPOLOGY_INDEX } from './helpers';

export type RestingGlutenValue = {
    encoded: number;
    panel: GlutenPatch[keyof GlutenPatch];
};

function nameAtEncodedIndex(map: Readonly<Record<string, number>>, encoded: number): string | undefined {
    return Object.entries(map).find(([, index]) => index === encoded)?.[0];
}

function indexMapFor(key: keyof GlutenPatch): Readonly<Record<string, number>> | undefined {
    switch (key) {
        case 'topology':
        case 'blendTopology':
            return TOPOLOGY_INDEX;
        case 'style':
            return STYLE_INDEX;
        case 'detection':
            return DETECTION_INDEX;
        case 'stereoMode':
            return STEREO_MODE_INDEX;
        default:
            return undefined;
    }
}

function panelValueAt(key: keyof GlutenPatch, encoded: number): GlutenPatch[keyof GlutenPatch] {
    const fallback = DEFAULT_PATCH[key];
    if (typeof fallback === 'number') {
        return encoded;
    }
    if (typeof fallback === 'boolean') {
        return encoded > 0.5;
    }

    const indexMap = indexMapFor(key);
    return indexMap === undefined ? fallback : (nameAtEncodedIndex(indexMap, encoded) ?? fallback);
}

function normalizedEncodedValue(key: keyof GlutenPatch, value: number): number {
    const fallback = DEFAULT_PATCH[key];
    if (typeof fallback === 'number') {
        const truncated = key === 'thrust' || key === 'recovery' || key === 'vcaType' ? Math.trunc(value) : value;
        const clamped = clampDeviceParameterValue({ deviceType: 'gluten', paramId: key, value: truncated });
        return key === 'oversampling' ? clampOversampling(clamped) : clamped;
    }
    if (typeof fallback === 'boolean' || key === 'detection') {
        return value > 0.5 ? 1 : 0;
    }
    if (indexMapFor(key) !== undefined) {
        return Math.min(255, Math.max(0, Math.trunc(value)));
    }
    return value;
}

/** What the project rests on for a parameter: its saved value, what a saved parameter derives, or its default. */
export function restingGlutenValue(deviceId: string, key: keyof GlutenPatch): RestingGlutenValue | undefined {
    const device = (trackStore.value?.tracks ?? [])
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    if (!device) {
        return undefined;
    }

    const saved = device.parameterValues[key];
    const derived =
        saved === undefined ? derivedDeviceParameterValue(device.type, key, device.parameterValues) : undefined;
    const raw = saved ?? derived ?? encodeGlutenValue(key, DEFAULT_PATCH[key]) ?? undefined;
    if (raw === undefined) {
        return undefined;
    }

    const encoded = normalizedEncodedValue(key, raw);
    return { encoded, panel: panelValueAt(key, encoded) };
}
