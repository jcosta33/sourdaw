import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import { type RetainedCompilation } from '../models/RetainedCompilation';

import { getCancellationPhrases } from './agentReference/groundingStrategies/getCancellationCues';
import { readNegatedMakeIt } from './agentReference/groundingStrategies/readNegatedMakeIt';
import { getBriefMixIntentCatalog } from './getBriefMixIntentCatalog';
import { type CatalogBriefMixAlternative } from './readBriefMixAlternatives';
import { type CatalogBriefMixIntent } from './readBriefMixIntent';

/**
 * Whether the request says not to make this catalogue quality ("don't make it warm"), or asks for no
 * change at all beside its limits. A corrective quality names a fault its recipes remove, so "don't make
 * it muddy" never refuses it.
 */
function readQualityRefusal(prompt: string): (descriptor: string) => boolean {
    const text = prompt.toLocaleLowerCase();
    const request = readNegatedMakeIt(text, getCancellationPhrases(text));
    const corrective: readonly string[] = getBriefMixIntentCatalog().correctiveDescriptors;
    return (descriptor) =>
        request.asksOnlyForLimits || (!corrective.includes(descriptor) && request.refusesQuality(descriptor));
}

/** The provider's mix selection and readings without the qualities the request says not to make. */
export function withoutRefusedQualities(
    prompt: string,
    selection: { mixIntent: CatalogBriefMixIntent; alternatives: readonly CatalogBriefMixAlternative[] }
): { mixIntent: CatalogBriefMixIntent; alternatives: readonly CatalogBriefMixAlternative[] } {
    const refuses = readQualityRefusal(prompt);
    const { catalogId, requestedDescriptors } = selection.mixIntent;
    const readings = new Map<string, CatalogBriefMixAlternative>();
    for (const alternative of selection.alternatives) {
        const kept = alternative.requestedDescriptors.filter((descriptor) => !refuses(descriptor));
        const characters = kept.toSorted().join(',');
        if (kept.length > 0 && !readings.has(characters)) {
            readings.set(characters, { name: alternative.name, requestedDescriptors: kept });
        }
    }
    const alternatives = [...readings.values()];
    // One reading left is no choice to offer, so it becomes the selection.
    const only = alternatives.length === 1 ? alternatives[0] : undefined;
    const selected = only?.requestedDescriptors ?? requestedDescriptors.filter((descriptor) => !refuses(descriptor));
    return {
        mixIntent: { catalogId, requestedDescriptors: selected },
        alternatives: only === undefined ? alternatives : [],
    };
}

/** The first quality a compiled recipe was made for that the request says not to make, or null. */
export function findRefusedRecipeQuality(prompt: string, compilations: readonly RetainedCompilation[]): string | null {
    const refuses = readQualityRefusal(prompt);
    const recipeIds = compilations.flatMap((compiled) =>
        compiled.kind === 'recipe' ? [compiled.recipe.recipeId] : []
    );
    const { recipes } = getMixRecipeCatalog();
    for (const recipeId of recipeIds) {
        const descriptor = recipes.find((recipe) => recipe.id === recipeId)?.descriptor;
        if (descriptor !== undefined && descriptor !== null && refuses(descriptor)) {
            return descriptor;
        }
    }
    return null;
}
