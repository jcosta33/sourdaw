import { type AdoptedRecipe } from '../models/AdoptedRecipe';
import { type PendingAppActionConfirmation } from '../stores/pendingActionConfirmationStore';

/**
 * The recipes a confirmation's approval snapshot records: any explicitly adopted recipes, plus the
 * single recipe a measured preview at the confirmation's own revision carried as `recipeSource`.
 */
export function readConfirmationAdoptedRecipes(confirmation: PendingAppActionConfirmation): AdoptedRecipe[] {
    const { adoptedRecipes, measuredPreview } = confirmation.approvalSnapshot;
    const recipes = Array.from(adoptedRecipes ?? []);
    if (measuredPreview?.revision === confirmation.projectRevision && measuredPreview.recipeSource !== undefined) {
        recipes.push(measuredPreview.recipeSource);
    }
    return recipes;
}
