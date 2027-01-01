import { logger } from '#/infra/logger/appLogger';
import { GRINDER_NEURAL_MODEL_MODE_KEY, GRINDER_NEURAL_MODEL_SLOT_KEY } from '#/utils/grinderNeuralParameterLaw';

import { type GrinderNeuralLibraryEntry } from '../../models/GrinderPatch';
import { hydrateGrinderNeuralModelFromProject } from '../hydrateGrinderNeuralModelFromProject';

import { commitGrinderPatchBatch } from './commitGrinderPatchBatch';
import { getNeuralModelSlot } from './getNeuralModelSlot';
import { NEURAL_PLACEMENTS, NEURAL_TIERS } from './helpers';

function readObservedBuiltinSlot(saved: Readonly<Record<string, number>>): number | null {
    const raw = saved[GRINDER_NEURAL_MODEL_SLOT_KEY];
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : null;
}

/**
 * Commit a built-in Grinder factory neural voice selection as one atomic undo step.
 */
export function commitGrinderNeuralVoice(deviceId: string, model: GrinderNeuralLibraryEntry): Promise<void> {
    const slot = getNeuralModelSlot(model.id);
    if (slot === null) {
        return Promise.resolve();
    }

    const placementIndex = NEURAL_PLACEMENTS.indexOf(model.placement);
    const tierIndex = NEURAL_TIERS.indexOf('standard');
    const entries: Array<readonly [string, number]> = [
        [GRINDER_NEURAL_MODEL_MODE_KEY, 0],
        [GRINDER_NEURAL_MODEL_SLOT_KEY, slot],
        ['neuralPlacement', placementIndex >= 0 ? placementIndex : 0],
        ['neuralTier', tierIndex >= 0 ? tierIndex : 0],
    ];

    return commitGrinderPatchBatch(deviceId, (saved) => ({
        entries,
        keepIfAbsent: (paramId) => paramId === GRINDER_NEURAL_MODEL_SLOT_KEY,
        groupLabel: `Select Grinder voice ${model.name}`,
        observePriorSlot: readObservedBuiltinSlot(saved),
        onCommitted: () => {
            void hydrateGrinderNeuralModelFromProject({ deviceId, logger, force: false });
        },
    }));
}
