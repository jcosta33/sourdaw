import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import { readVibeRunCandidates } from './readVibeRunCandidates';

/**
 * How many batches the authored recipes would plan for these characters on this project, before
 * anything is measured: the same candidate step a vibe run begins with, so a reading that counts zero
 * here would schedule nothing.
 */
export function countVibeRunCandidateBatches(
    input: Parameters<typeof readVibeRunCandidates>[0] & { prompt: string }
): number {
    return readVibeRunCandidates(input, getMixRecipeCatalog(), []).plan.batches.length;
}
