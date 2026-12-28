import { trackStore } from '#/modules/Arrangement/stores';
import { derivedDeviceParameterValue } from '#/modules/Arrangement/useCases';

import { DEFAULT_PATCH, type GlutenPatch } from '../../models/GlutenPatch';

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
    const encoded = saved ?? derived ?? encodeGlutenValue(key, DEFAULT_PATCH[key]) ?? undefined;
    if (encoded === undefined) {
        return undefined;
    }

    return { encoded, panel: panelValueAt(key, encoded) };
}
