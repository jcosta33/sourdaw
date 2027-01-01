import { logger } from '#/infra/logger/appLogger';

import { type GrinderPatch, migrateGrinderPatch } from '../../models/GrinderPatch';
import { loadGrinderPatch } from '../../stores/grinderStore';
import { hydrateGrinderNeuralModelFromProject } from '../hydrateGrinderNeuralModelFromProject';

import { commitGrinderPatchBatch } from './commitGrinderPatchBatch';

/**
 * Commit a factory preset load (other than Rectifier Heavy) as one atomic undo step.
 */
export function commitGrinderPresetBatch(deviceId: string, patch: GrinderPatch, presetName: string): Promise<void> {
    const migratedPatch = migrateGrinderPatch({ ...patch, name: presetName });
    return commitGrinderPatchBatch(deviceId, () => ({
        patch: migratedPatch,
        groupLabel: `Load Grinder preset ${presetName}`,
        onCommitted: () => {
            loadGrinderPatch(deviceId, migratedPatch);
            void hydrateGrinderNeuralModelFromProject({ deviceId, logger, force: false });
        },
    }));
}
