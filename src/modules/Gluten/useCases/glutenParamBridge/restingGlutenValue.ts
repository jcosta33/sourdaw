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

const INDEX_MAPS: Partial<Record<keyof GlutenPatch, Readonly<Record<string, number>>>> = {
    topology: TOPOLOGY_INDEX,
    blendTopology: TOPOLOGY_INDEX,
    style: STYLE_INDEX,
    detection: DETECTION_INDEX,
    stereoMode: STEREO_MODE_INDEX,
};

function indexMapFor(key: keyof GlutenPatch): Readonly<Record<string, number>> | undefined {
    return INDEX_MAPS[key];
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
    const indexMap = indexMapFor(key);
    if (indexMap !== undefined) {
        const index = Math.min(255, Math.max(0, Math.trunc(value)));
        if (nameAtEncodedIndex(indexMap, index) !== undefined) {
            return index;
        }
        return encodeGlutenValue(key, fallback) ?? 0;
    }
    return value;
}

function savedOrDerivedEncodedValue(
    deviceType: string,
    key: keyof GlutenPatch,
    savedValues: Readonly<Record<string, number>>
): number | undefined {
    const fallback = encodeGlutenValue(key, DEFAULT_PATCH[key]) ?? undefined;
    const stored: unknown = savedValues[key];
    if (typeof stored === 'number' && Number.isFinite(stored)) {
        return stored;
    }
    if (Object.hasOwn(savedValues, key)) {
        return fallback;
    }
    const derived = derivedDeviceParameterValue(deviceType, key, savedValues);
    if (derived !== undefined && Number.isFinite(derived)) {
        return derived;
    }
    return fallback;
}

/** What the project rests on for a parameter: its saved value, what a saved parameter derives, or its default. */
export function restingGlutenValue(deviceId: string, key: keyof GlutenPatch): RestingGlutenValue | undefined {
    const device = (trackStore.value?.tracks ?? [])
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    if (!device) {
        return undefined;
    }

    const raw = savedOrDerivedEncodedValue(device.type, key, device.parameterValues);
    if (raw === undefined) {
        return undefined;
    }

    const encoded = normalizedEncodedValue(key, raw);
    return { encoded, panel: panelValueAt(key, encoded) };
}
