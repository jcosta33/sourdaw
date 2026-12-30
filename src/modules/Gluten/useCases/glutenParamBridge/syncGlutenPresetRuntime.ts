import { derivedDeviceParameterValue } from '#/modules/Arrangement/useCases';

import { DEFAULT_PATCH } from '../../models/GlutenPatch';
import { GLUTEN_PRESET_PARAMETER_ORDER } from '../../models/GlutenPresetParameterOrder';

import { glutenPreviewLedger } from './glutenParamPreviewLedger';
import { bridgeDeps, encodeGlutenValue, paramBatcher } from './helpers';
import { hydrateGlutenPatchFromProject } from './hydrateGlutenPatchFromProject';

export function syncGlutenPresetRuntime(
    trackId: string,
    deviceId: string,
    parameters: Readonly<Record<string, number | null>>,
    name: string
): void {
    glutenPreviewLedger.clearDevice(deviceId);
    hydrateGlutenPatchFromProject(deviceId, name);
    const saved = Object.fromEntries(
        Object.entries(parameters).flatMap(([key, value]) => (value === null ? [] : [[key, value]]))
    );
    for (const key of GLUTEN_PRESET_PARAMETER_ORDER) {
        paramBatcher.cancel(`${deviceId}:${key}`);
        const value =
            saved[key] ??
            derivedDeviceParameterValue('gluten', key, saved) ??
            encodeGlutenValue(key, DEFAULT_PATCH[key]);
        if (value === null) {
            throw new Error(`Gluten has no encoded default for ${key}`);
        }
        bridgeDeps.updateDeviceParam(trackId, deviceId, key, value);
    }
}
