import { type CrustPatch } from '../../models/CrustPatch';
import { setCrustParam } from '../../stores/crustStore';

import { commitCrustChoice } from './commitCrustChoice';
import { createFlushHandlers } from './createFlushHandlers';
import { crustBridgeDeps, encodeCrustValue, paramBatcher } from './helpers';

const { flushParam: flushCrustParam } = createFlushHandlers(crustBridgeDeps);

export function setCrustParamWithAudio<Key extends keyof CrustPatch>(
    deviceId: string,
    key: Key,
    value: CrustPatch[Key]
): void {
    // Encode before touching the store so we can tell apart three cases:
    //  - null      → the key has an engine index table but this value isn't in
    //                it (corrupt/unknown enum). Skip BOTH writes or the store
    //                and engine diverge.
    //  - undefined → store-only key with no engine encoding (streamingPreset,
    //                name). Still write the store; only the engine push is
    //                skipped — otherwise selecting a loudness target would
    //                never reach patch.streamingPreset.
    //  - number    → encoded; a switch or choice is committed as an undo step,
    //                a number is written and its engine push scheduled.
    const encodedValue = encodeCrustValue(key, value);
    if (encodedValue === null) {
        return;
    }

    const target = crustBridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    if (encodedValue !== undefined && typeof value !== 'number') {
        void commitCrustChoice(deviceId, key, value, encodedValue);
        return;
    }

    setCrustParam(deviceId, key, value);
    if (encodedValue === undefined) {
        return;
    }

    const compositeKey = `${deviceId}:${key}`;
    paramBatcher.schedule(compositeKey, { deviceId, key, value: encodedValue }, flushCrustParam);
}
