import { logger } from '#/infra/logger/appLogger';
import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { getEligibleDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { type applyRuntimeGrinderPreset } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type GrinderFactoryPresetAction } from '../../events/grinderAppActions';
import { resolveGrinderImportedNeuralPatch } from '../../models/GrinderNeuralModelContent';
import { grinderNeuralLibraryStore } from '../../stores/grinderNeuralLibraryStore';
import { getGrinderState, replaceGrinderProjectParameters } from '../../stores/grinderStore';
import {
    grinderNeuralHydration,
    type GrinderExplicitSyncToken,
    type GrinderLoadedModelSnapshot,
} from '../grinderNeuralHydrationState';

import { buildRectifierHeavyPlayback } from './buildRectifierHeavyPlayback';
import { getRectifierHeavyPresetImage } from './getRectifierHeavyPresetImage';
import { paramBatcher } from './helpers';
import { rectifierHeavyInstallations } from './rectifierHeavyInstallationState';

type Payload = GrinderFactoryPresetAction['payload'];
type Dependencies = Readonly<{
    play: typeof applyRuntimeGrinderPreset;
    readEffectiveValue: Parameters<typeof buildRectifierHeavyPlayback>[2];
}>;

function currentProjectValues(payload: Payload): Record<string, number> | null {
    const { trackId, deviceId } = payload;
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible' || target.trackId !== trackId) {
        return null;
    }
    const raw = trackStore.value?.tracks
        .find((track) => track.id === trackId)
        ?.devices.find((device) => device.id === deviceId)?.parameterValues;
    const captured = payload.direction === 'undo' ? payload.before : payload.after;
    if (
        !raw ||
        !Object.entries(captured).every(([key, value]) =>
            value === null ? !Object.hasOwn(raw, key) : Object.is(raw[key], value)
        )
    ) {
        return null;
    }
    return getEligibleDeviceParameterValues(deviceId);
}

function isImportedNeuralPatch(neural: unknown): boolean {
    return (
        typeof neural === 'object' &&
        neural !== null &&
        'neuralModelMode' in neural &&
        neural.neuralModelMode === 'imported'
    );
}

function readPlaybackNeuralDigest(values: Readonly<Record<string, number>>, modelJson: string | null): string | null {
    if (!modelJson) {
        return null;
    }
    const resolved = resolveGrinderImportedNeuralPatch(values, grinderNeuralLibraryStore.value?.entries ?? []);
    return resolved.status === 'resolved' ? resolved.modelDigest : null;
}

function rollbackSyncOnFailure(
    deviceId: string,
    syncToken: GrinderExplicitSyncToken | null,
    keepImportedActive: boolean,
    priorLoadedModels: GrinderLoadedModelSnapshot
): boolean {
    if (syncToken === null) {
        return true;
    }
    if (!grinderNeuralHydration.isExplicitSyncCurrent(deviceId, syncToken)) {
        return false;
    }
    if (keepImportedActive) {
        grinderNeuralHydration.rollbackExplicitImportedSync(deviceId, priorLoadedModels);
    }
    return true;
}

export async function applyRectifierHeavyRuntime(
    payload: Payload,
    { play, readEffectiveValue }: Dependencies
): Promise<void> {
    const values = currentProjectValues(payload);
    if (!values) {
        return;
    }
    const { deviceId } = payload;
    const installation = {};
    rectifierHeavyInstallations.set(deviceId, installation);
    const hadImportedActive = grinderNeuralHydration.needsBuiltinRevert(deviceId);
    const priorLoadedModels = grinderNeuralHydration.snapshotLoadedModels(deviceId);
    let targetIsImported = false;
    let syncToken: GrinderExplicitSyncToken | null = null;
    try {
        const playback = buildRectifierHeavyPlayback(payload, values, readEffectiveValue);
        for (const { parameterId } of playback.web.parameters) {
            paramBatcher.cancel(`${deviceId}:${parameterId}`);
        }
        targetIsImported = isImportedNeuralPatch(playback.web.neural);
        syncToken = grinderNeuralHydration.recordExplicitSync(
            deviceId,
            readPlaybackNeuralDigest(values, playback.native.modelJson),
            { importedActive: targetIsImported }
        );
        const previous = getGrinderState(deviceId);
        const name =
            payload.direction === 'undo' ? previous.basePatch.name : getRectifierHeavyPresetImage()?.patch.name;
        const installed = play(playback);
        replaceGrinderProjectParameters(deviceId, values, name);
        await installed;
    } catch (error) {
        if (!rollbackSyncOnFailure(deviceId, syncToken, hadImportedActive || targetIsImported, priorLoadedModels)) {
            return;
        }
        if (rectifierHeavyInstallations.get(deviceId) !== installation) {
            return;
        }
        if (!currentProjectValues(payload)) {
            return;
        }
        logger.error(new Error('Could not synchronize the Grinder preset to live audio', { cause: error }));
        notifyUser('Grinder saved the preset change, but live audio could not confirm it.', 'warning');
    } finally {
        if (rectifierHeavyInstallations.get(deviceId) === installation) {
            rectifierHeavyInstallations.delete(deviceId);
        }
    }
}
