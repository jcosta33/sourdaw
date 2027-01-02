import { type LevainPatch } from '../../models/LevainPatch';

import { levainBridge } from './levainBridge';

export const applyPatchToEngine = (
    deviceId: string,
    patch: LevainPatch,
    savedParameters: Readonly<Record<string, number>>,
    options?: { applyLoadedSpace?: boolean }
): void => {
    levainBridge().applyPatchToEngine(deviceId, patch, savedParameters, options);
};
