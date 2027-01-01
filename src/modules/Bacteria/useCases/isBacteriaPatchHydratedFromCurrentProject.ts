import { valuesEqual } from '#/utils/structuralEquality';

import { getHydratedBacteriaDeviceState, isBacteriaPatchHydrated } from '../stores/bacteriaStore';

import { findProjectDeviceState } from './findProjectDeviceState';

/**
 * Whether the live session patch was hydrated from the project `deviceState`
 * that project truth still holds. A changed or removed chunk means the
 * session patch is stale and must be reconciled before capture or morph.
 */
export function isBacteriaPatchHydratedFromCurrentProject(deviceId: string): boolean {
    return (
        isBacteriaPatchHydrated(deviceId) &&
        valuesEqual(getHydratedBacteriaDeviceState(deviceId), findProjectDeviceState(deviceId))
    );
}
