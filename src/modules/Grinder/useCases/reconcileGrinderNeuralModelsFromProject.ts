import { logger } from '#/infra/logger/appLogger';
import { getTrackStoreState } from '#/modules/Arrangement/useCases';
import { GRINDER_NEURAL_MODEL_SLOT_KEY } from '#/utils/grinderNeuralParameterLaw';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { needsGrinderNeuralLibraryRestore } from '../models/GrinderNeuralModelContent';

import { grinderNeuralHydration } from './grinderNeuralHydrationState';
import { hydrateGrinderNeuralModelFromProject } from './hydrateGrinderNeuralModelFromProject';

function readBuiltinSlot(parameterValues: Readonly<Record<string, unknown>>): number | null {
    const raw = parameterValues[GRINDER_NEURAL_MODEL_SLOT_KEY];
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : null;
}

function shouldHydrateSlot(deviceId: string, parameterValues: Readonly<Record<string, unknown>>): boolean {
    const needsRestore = needsGrinderNeuralLibraryRestore(parameterValues);
    if (needsRestore || grinderNeuralHydration.needsBuiltinRevert(deviceId)) {
        return true;
    }
    const slot = readBuiltinSlot(parameterValues);
    if (!grinderNeuralHydration.hasObservedBuiltinSlot(deviceId)) {
        grinderNeuralHydration.observeBuiltinSlot(deviceId, slot);
        return false;
    }
    return grinderNeuralHydration.lastBuiltinSlot(deviceId) !== slot;
}

/**
 * Reconcile every Grinder device's imported `.nam` neural model against
 * project truth after document-origin changes (project load, undo, peer sync),
 * including transitions from an imported capture back to a built-in model and
 * built-in slot changes after initial load.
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
            if (shouldHydrateSlot(device.id, device.parameterValues)) {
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
