import { getBriefMixIntentCatalog } from './getBriefMixIntentCatalog';
import { type CatalogBriefMixAlternative } from './readBriefMixAlternatives';
import { type CatalogBriefMixIntent } from './readBriefMixIntent';
import { readMakeItLimits } from './readMakeItLimits';

type MixSelection = { mixIntent: CatalogBriefMixIntent; alternatives: readonly CatalogBriefMixAlternative[] };

/**
 * The provider's mix selection and readings without the qualities the request says not to make, or with
 * none when it only states limits. A corrective quality names a fault its recipes remove, so "don't make
 * it muddy" never refuses it.
 */
export function withoutRefusedQualities(prompt: string, selection: MixSelection): MixSelection {
    const limits = readMakeItLimits(prompt);
    const corrective: readonly string[] = getBriefMixIntentCatalog().correctiveDescriptors;
    function keeps(descriptor: string): boolean {
        return !limits.asksOnlyForLimits && (corrective.includes(descriptor) || !limits.refusesQuality(descriptor));
    }
    const readings = new Map<string, CatalogBriefMixAlternative>();
    for (const { name, requestedDescriptors } of selection.alternatives) {
        const kept = requestedDescriptors.filter(keeps);
        const characters = kept.toSorted().join(',');
        if (kept.length > 0 && !readings.has(characters)) {
            readings.set(characters, { name, requestedDescriptors: kept });
        }
    }
    const alternatives = [...readings.values()];
    // One reading left is no choice to offer, so it becomes the selection.
    const only = alternatives.length === 1 ? alternatives[0] : undefined;
    const requestedDescriptors = only?.requestedDescriptors ?? selection.mixIntent.requestedDescriptors.filter(keeps);
    return {
        mixIntent: { catalogId: selection.mixIntent.catalogId, requestedDescriptors },
        alternatives: only === undefined ? alternatives : [],
    };
}
