import { trackStore } from '#/modules/Arrangement/stores';
import { derivedDeviceParameterValue } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../models/CrustPatch';
import { getCrustState, setCrustParam } from '../../stores/crustStore';

import { algorithmFromStyle } from './algorithmFromStyle';
import { encodeCrustValue } from './helpers';
import { hydrateCrustPatchFromProject } from './hydrateCrustPatchFromProject';

function readSavedValues(deviceId: string): Readonly<Record<string, number>> {
    const device = trackStore.value?.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    return device?.parameterValues ?? {};
}

/**
 * Whether the control already shows `encoded` and the engine already plays it.
 * Both are asked because a click can arrive while the one before it is still
 * being committed, when the control is ahead of the project.
 */
function isInForce(deviceId: string, key: keyof CrustPatch, encoded: number): boolean {
    const saved = readSavedValues(deviceId);
    const played =
        saved[key] ??
        derivedDeviceParameterValue('crust', key, saved) ??
        encodeCrustValue(key, DEFAULT_CRUST_PATCH[key]);
    const shown = encodeCrustValue(key, getCrustState(deviceId).patch[key]);
    return played === encoded && shown === encoded;
}

/** The one parameter write that puts the choice in force, or nothing when it already is. */
function choiceWrite<Key extends keyof CrustPatch>(
    deviceId: string,
    key: Key,
    value: CrustPatch[Key],
    encodedValue: number
): { paramId: string; value: number } | null {
    if (!isInForce(deviceId, key, encodedValue)) {
        return { paramId: key, value: encodedValue };
    }
    if (key !== 'style' || typeof value !== 'string') {
        return null;
    }

    // Picking the current style again brings back its algorithm after another was chosen.
    const encodedAlgorithm = encodeCrustValue('algorithm', algorithmFromStyle(value));
    if (typeof encodedAlgorithm !== 'number' || isInForce(deviceId, 'algorithm', encodedAlgorithm)) {
        return null;
    }
    return { paramId: 'algorithm', value: encodedAlgorithm };
}

function showChoice<Key extends keyof CrustPatch>(deviceId: string, key: Key, value: CrustPatch[Key]): void {
    setCrustParam(deviceId, key, value);
    if (key !== 'style' || typeof value !== 'string') {
        return;
    }
    const algorithm = algorithmFromStyle(value);
    if (algorithm !== null) {
        setCrustParam(deviceId, 'algorithm', algorithm);
    }
}

/**
 * Commit a switch or choice as one undo step. The control answers at once, and
 * reads the project again when the write settles, whether or not it was taken.
 */
export async function commitCrustChoice<Key extends keyof CrustPatch>(
    deviceId: string,
    key: Key,
    value: CrustPatch[Key],
    encodedValue: number
): Promise<void> {
    const write = choiceWrite(deviceId, key, value, encodedValue);
    if (!write) {
        return;
    }
    showChoice(deviceId, key, value);

    try {
        await executeUserAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId,
                paramId: write.paramId,
                value: write.value,
                expectedDeviceType: 'crust',
                automationRecordingPolicy: 'suppressed',
            },
        });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Crust parameter change failed', 'error');
    } finally {
        hydrateCrustPatchFromProject(deviceId);
    }
}
