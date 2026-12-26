import { logger } from '#/infra/logger/appLogger';
import { getTrackStoreState } from '#/modules/Arrangement/useCases';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { needsGrinderNeuralLibraryRestore } from '../models/GrinderNeuralModelContent';

import { grinderNeuralHydration } from './grinderNeuralHydrationState';
import { hydrateGrinderNeuralModelFromProject } from './hydrateGrinderNeuralModelFromProject';

/**
 * Reconcile every Grinder device's imported `.nam` neural model against
 * project truth after document-origin changes (project load, undo, peer sync),
 * including transitions from an imported capture back to a built-in model.
 */
export function reconcileGrinderNeuralModelsFromProject(): void {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const liveGrinderIds = new Set<string>();
    const grindersToHydrate: string[] = [];
    for (const track of tracks) {
        for (const device of track.devices) {
            if (device.type !== DEVICE_TYPE_IDS.grinder) {
                continue;
            }
            liveGrinderIds.add(device.id);
            const needsRestore = needsGrinderNeuralLibraryRestore(device.parameterValues);
            if (needsRestore || grinderNeuralHydration.needsBuiltinRevert(device.id)) {
                grindersToHydrate.push(device.id);
            }
        }
    }
    grinderNeuralHydration.pruneAbsentDevices(liveGrinderIds);
    for (const deviceId of grindersToHydrate) {
        void hydrateGrinderNeuralModelFromProject({
            deviceId,
            logger,
            force: false,
        });
    }
}
