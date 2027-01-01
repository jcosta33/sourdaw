import { logger } from '#/infra/logger/appLogger';
import {
    GRINDER_NEURAL_CLEARED_DIGEST_WORD,
    GRINDER_NEURAL_CUSTOM_PARAM_PREFIX,
    GRINDER_NEURAL_DIGEST_PARAM_KEYS,
    GRINDER_NEURAL_MODEL_MODE_KEY,
} from '#/utils/grinderNeuralParameterLaw';

import { grinderNeuralProfileParams } from '../../models/GrinderNeuralProfileParams';
import { type GrinderImportedNeuralModel } from '../../models/GrinderPatch';
import { hydrateGrinderNeuralModelFromProject } from '../hydrateGrinderNeuralModelFromProject';

import { commitGrinderPatchBatch } from './commitGrinderPatchBatch';
import { NEURAL_PLACEMENTS, NEURAL_TIERS } from './helpers';

/**
 * Commit an imported NAM capture selection as one atomic undo step using numeric profile parameters.
 */
export function commitGrinderImportedNeuralModel(deviceId: string, entry: GrinderImportedNeuralModel): Promise<void> {
    const placementIndex = NEURAL_PLACEMENTS.indexOf(entry.placement);
    const tierIndex = NEURAL_TIERS.indexOf(entry.profile.preferredTier);
    const profileEntries = grinderNeuralProfileParams(entry.profile);

    return commitGrinderPatchBatch(deviceId, (saved) => {
        const needsDigestClear =
            !entry.profile.modelDigest &&
            !entry.profile.model &&
            GRINDER_NEURAL_DIGEST_PARAM_KEYS.some(
                (key) => Object.hasOwn(saved, key) && saved[key] !== GRINDER_NEURAL_CLEARED_DIGEST_WORD
            );
        const digestClearEntries: Array<readonly [string, number]> = [];
        if (needsDigestClear) {
            for (const key of GRINDER_NEURAL_DIGEST_PARAM_KEYS) {
                digestClearEntries.push([key, GRINDER_NEURAL_CLEARED_DIGEST_WORD]);
            }
        }
        return {
            entries: [
                ...digestClearEntries,
                ...profileEntries,
                [GRINDER_NEURAL_MODEL_MODE_KEY, 1],
                ['neuralPlacement', placementIndex >= 0 ? placementIndex : 0],
                ['neuralTier', tierIndex >= 0 ? tierIndex : 0],
            ],
            keepIfAbsent: (paramId) => paramId.startsWith(GRINDER_NEURAL_CUSTOM_PARAM_PREFIX),
            groupLabel: `Select Grinder capture ${entry.name}`,
            onCommitted: () => {
                void hydrateGrinderNeuralModelFromProject({ deviceId, logger, force: false });
            },
        };
    });
}
