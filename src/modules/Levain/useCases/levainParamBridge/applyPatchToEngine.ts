import { type LevainPatch } from '../../models/LevainPatch';

import { levainBridge } from './levainBridge';

export const applyPatchToEngine = (
    deviceId: string,
    patch: LevainPatch,
    savedParameters: Readonly<Record<string, number>>
): void => {
    levainBridge().applyPatchToEngine(deviceId, patch, savedParameters);
};
