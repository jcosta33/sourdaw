import { type CrustPatch } from '../../models/CrustPatch';
import { setCrustParam } from '../../stores/crustStore';

import { algorithmFromStyle } from './algorithmFromStyle';
import { createFlushHandlers } from './createFlushHandlers';
import {
    captureCrustChoicePreview,
    isCrustProjectedChoice,
    readEffectiveCrustAlgorithm,
    takeCrustChoicePreview,
} from './crustChoicePreviews';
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
    //  - number    → encoded; write the store and schedule the engine push.
    const encodedValue = encodeCrustValue(key, value);
    if (encodedValue === null) {
        return;
    }

    const target = crustBridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    let algorithm: ReturnType<typeof algorithmFromStyle> = null;
    if (key === 'style' && typeof value === 'string') {
        algorithm = algorithmFromStyle(value);
    }
    const encodedAlgorithm = algorithm === null ? undefined : encodeCrustValue('algorithm', algorithm);
    const derivedAlgorithm = typeof encodedAlgorithm === 'number' ? encodedAlgorithm : undefined;

    const choice = isCrustProjectedChoice(key) && typeof encodedValue === 'number';
    if (choice && !captureCrustChoicePreview(deviceId, key, encodedValue, derivedAlgorithm)) {
        return;
    }

    setCrustParam(deviceId, key, value);

    if (algorithm !== null) {
        // Style must precede its derived algorithm in the persisted record.
        setCrustParam(deviceId, 'algorithm', algorithm);
    }

    if (encodedValue === undefined) {
        return;
    }

    const compositeKey = `${deviceId}:${key}`;
    paramBatcher.schedule(compositeKey, { deviceId, key, value: encodedValue, derivedAlgorithm }, (batchKey, entry) => {
        if (!choice) {
            flushCrustParam(batchKey, entry);
            return;
        }
        const effectiveAlgorithm = key === 'style' ? readEffectiveCrustAlgorithm(deviceId) : undefined;
        const fields = takeCrustChoicePreview(deviceId, key);
        if (!fields) {
            return;
        }
        const derived = key === 'style' ? fields.get('algorithm') : undefined;
        flushCrustParam(batchKey, { ...entry, derivedAlgorithm: derived });
        if (key === 'style' && derived === undefined && effectiveAlgorithm !== undefined) {
            const target = crustBridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
            if (target.status === 'eligible') {
                crustBridgeDeps.updateDeviceParam(target.trackId, deviceId, 'algorithm', effectiveAlgorithm);
            }
        }
    });
}
