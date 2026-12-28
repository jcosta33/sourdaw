import { type PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { type metricGoalStateCodec } from '../metricGoalStateCodec';

/**
 * Recipe identity is provenance, not a figure: a whole re-preview whose fresh proofs measure the
 * same batch content names the single recipe its measured preview carried. A subset says nothing,
 * and a proof of another batch content is never given the recipe.
 */
export function restorePreviewRecipeSource(
    state: NonNullable<ReturnType<typeof metricGoalStateCodec>>,
    confirmation: PendingAppActionConfirmation,
    selectsSubset: boolean
): NonNullable<ReturnType<typeof metricGoalStateCodec>> {
    const measuredPreview = confirmation.approvalSnapshot.measuredPreview;
    if (selectsSubset || measuredPreview?.recipeSource === undefined) {
        return state;
    }
    const source = measuredPreview;
    return {
        ...state,
        proofs: state.proofs.map((proof) => {
            if (proof.preview.batchContentHash !== source.batchContentHash) {
                return proof;
            }
            return { ...proof, preview: { ...proof.preview, recipeSource: source.recipeSource } };
        }),
    };
}
