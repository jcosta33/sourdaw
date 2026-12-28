import { derivedDeviceParameterValue } from '#/modules/Arrangement/useCases';
import { trackStore } from '#/modules/Arrangement/stores';

import { DEFAULT_PATCH, type GlutenPatch } from '../../models/GlutenPatch';

import { DETECTION_INDEX, encodeGlutenValue, STEREO_MODE_INDEX, STYLE_INDEX, TOPOLOGY_INDEX } from './helpers';

function findGlutenDevice(deviceId: string) {
    return (trackStore.value?.tracks ?? []).flatMap((track) => track.devices).find((device) => device.id === deviceId);
}

/** What the project saves for one of a device's parameters; `undefined` when it saves none. */
export function savedGlutenValue(deviceId: string, key: string): number | undefined {
    return findGlutenDevice(deviceId)?.parameterValues[key];
}

/** What the project holds for a parameter: its saved value, what a saved parameter derives, or its default. */
export function restingGlutenEncodedValue(deviceId: string, key: keyof GlutenPatch): number | undefined {
    const device = findGlutenDevice(deviceId);
    if (!device) {
        return undefined;
    }

    const saved = device.parameterValues[key];
    if (saved !== undefined) {
        return saved;
    }

    const derived = derivedDeviceParameterValue(device.type, key, device.parameterValues);
    if (derived !== undefined) {
        return derived;
    }

    return encodeGlutenValue(key, DEFAULT_PATCH[key]) ?? undefined;
}

function nameAtEncodedIndex(map: Readonly<Record<string, number>>, encoded: number): string | undefined {
    return Object.entries(map).find(([, index]) => index === encoded)?.[0];
}

/** The panel value of a parameter at the value the project rests on. */
export function restingGlutenPanelValue(deviceId: string, key: keyof GlutenPatch): GlutenPatch[keyof GlutenPatch] {
    const encoded = restingGlutenEncodedValue(deviceId, key);
    const fallback = DEFAULT_PATCH[key];
    if (encoded === undefined) {
        return fallback;
    }

    if (typeof fallback === 'number') {
        return encoded;
    }
    if (typeof fallback === 'boolean') {
        return encoded > 0.5;
    }

    switch (key) {
        case 'topology':
        case 'blendTopology':
            return nameAtEncodedIndex(TOPOLOGY_INDEX, encoded) ?? fallback;
        case 'style':
            return nameAtEncodedIndex(STYLE_INDEX, encoded) ?? fallback;
        case 'detection':
            return nameAtEncodedIndex(DETECTION_INDEX, encoded) ?? fallback;
        case 'stereoMode':
            return nameAtEncodedIndex(STEREO_MODE_INDEX, encoded) ?? fallback;
        default:
            return fallback;
    }
}
