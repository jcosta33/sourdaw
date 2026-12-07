import { logger } from '#/infra/logger/appLogger';
import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { getEligibleDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { type applyRuntimeGrinderPreset } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type GrinderFactoryPresetAction } from '../../events/grinderAppActions';
import {
    needsGrinderNeuralLibraryRestore,
    resolveGrinderImportedNeuralPatch,
} from '../../models/GrinderNeuralModelContent';
import { grinderNeuralLibraryStore } from '../../stores/grinderNeuralLibraryStore';
import { getGrinderState, replaceGrinderProjectParameters } from '../../stores/grinderStore';
import {
    grinderNeuralHydration,
    type GrinderExplicitSyncToken,
    type GrinderLoadedModelSnapshot,
} from '../grinderNeuralHydrationState';
import { restoreGrinderNeuralLibrary } from '../restoreGrinderNeuralLibrary';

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

type RollbackContext = Readonly<{
    syncToken: GrinderExplicitSyncToken;
    keepImportedActive: boolean;
    priorLoadedModels: GrinderLoadedModelSnapshot;
}>;

type PreparedPlaybackInstall = Readonly<{
    playback: ReturnType<typeof buildRectifierHeavyPlayback>;
    name: string | undefined;
    rollback: RollbackContext;
}>;

function rollbackSyncOnFailure(deviceId: string, rollback: RollbackContext | null): boolean {
    if (rollback === null) {
        return true;
    }
    if (!grinderNeuralHydration.isExplicitSyncCurrent(deviceId, rollback.syncToken)) {
        return false;
    }
    if (rollback.keepImportedActive) {
        grinderNeuralHydration.rollbackExplicitImportedSync(deviceId, rollback.priorLoadedModels);
    }
    return true;
}

function preparePlaybackInstall(
    payload: Payload,
    values: Record<string, number>,
    readEffectiveValue: Dependencies['readEffectiveValue']
): PreparedPlaybackInstall {
    const { deviceId } = payload;
    const hadImportedActive = grinderNeuralHydration.needsBuiltinRevert(deviceId);
    const priorLoadedModels = grinderNeuralHydration.snapshotLoadedModels(deviceId);
    const playback = buildRectifierHeavyPlayback(payload, values, readEffectiveValue);
    for (const { parameterId } of playback.web.parameters) {
        paramBatcher.cancel(`${deviceId}:${parameterId}`);
    }
    const targetIsImported = isImportedNeuralPatch(playback.web.neural);
    const syncToken = grinderNeuralHydration.recordExplicitSync(
        deviceId,
        readPlaybackNeuralDigest(values, playback.native.modelJson),
        { importedActive: targetIsImported }
    );
    const previous = getGrinderState(deviceId);
    const name = payload.direction === 'undo' ? previous.basePatch.name : getRectifierHeavyPresetImage()?.patch.name;
    return {
        playback,
        name,
        rollback: {
            syncToken,
            keepImportedActive: hadImportedActive || targetIsImported,
            priorLoadedModels,
        },
    };
}

function handleInstallFailure(
    payload: Payload,
    installation: object,
    rollback: RollbackContext | null,
    error: unknown
): void {
    const { deviceId } = payload;
    if (!rollbackSyncOnFailure(deviceId, rollback)) {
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
}

export async function applyRectifierHeavyRuntime(
    payload: Payload,
    { play, readEffectiveValue }: Dependencies
): Promise<void> {
    const initialValues = currentProjectValues(payload);
    if (!initialValues) {
        return;
    }
    const { deviceId } = payload;
    const installation = {};
    rectifierHeavyInstallations.set(deviceId, installation);
    let rollback: RollbackContext | null = null;
    try {
        let values = initialValues;
        if (needsGrinderNeuralLibraryRestore(initialValues) && !grinderNeuralLibraryStore.value?.hydrated) {
            grinderNeuralHydration.beginExplicitSync(deviceId);
            await restoreGrinderNeuralLibrary();
            if (rectifierHeavyInstallations.get(deviceId) !== installation) {
                return;
            }
            const refreshedValues = currentProjectValues(payload);
            if (!refreshedValues) {
                return;
            }
            values = refreshedValues;
        }
        const prepared = preparePlaybackInstall(payload, values, readEffectiveValue);
        rollback = prepared.rollback;
        const installed = play(prepared.playback);
        replaceGrinderProjectParameters(deviceId, values, prepared.name);
        await installed;
    } catch (error) {
        handleInstallFailure(payload, installation, rollback, error);
    } finally {
        if (rectifierHeavyInstallations.get(deviceId) === installation) {
            rectifierHeavyInstallations.delete(deviceId);
        }
    }
}
