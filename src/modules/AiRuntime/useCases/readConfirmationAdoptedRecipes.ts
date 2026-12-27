import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';

import { type AdoptedRecipe } from '../models/AdoptedRecipe';
import { type PendingAppActionConfirmation } from '../stores/pendingActionConfirmationStore';

import { digestCommandBatchContent } from './digestCommandBatchContent';

type ConfirmationBatch = NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']>;
type ConfirmationPreview = NonNullable<PendingAppActionConfirmation['approvalSnapshot']['measuredPreview']>;

/** Whether the measured preview rendered the exact content of the batch the confirmation now holds. */
function measuredPreviewDescribesBatch(
    measuredPreview: ConfirmationPreview,
    commandBatch: ConfirmationBatch | undefined
): boolean {
    if (commandBatch === undefined) {
        return false;
    }
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    return parsed.status === 'valid' && digestCommandBatchContent(parsed.envelope) === measuredPreview.batchContentHash;
}

/**
 * The recipes a confirmation's approval snapshot records: any explicitly adopted recipes, plus the
 * single recipe a measured preview carried as `recipeSource`. Recipe identity is provenance, not a
 * figure: it stays while the batch holds the same content, whatever revision it is anchored to. The
 * figures and proofs stay bound to the revision that rendered them.
 */
export function readConfirmationAdoptedRecipes(confirmation: PendingAppActionConfirmation): AdoptedRecipe[] {
    const { adoptedRecipes, commandBatch, measuredPreview } = confirmation.approvalSnapshot;
    const recipes = Array.from(adoptedRecipes ?? []);
    if (measuredPreview?.recipeSource !== undefined && measuredPreviewDescribesBatch(measuredPreview, commandBatch)) {
        recipes.push(measuredPreview.recipeSource);
    }
    return recipes;
}
