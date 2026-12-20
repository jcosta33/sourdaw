import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import { type ProjectContext, type ProjectContextProductionBrief } from '../../models/ProjectContext';
import { readExplicitProtections } from '../agentReference/readExplicitProtections';
import { BRIEF_ALTERNATIVE_NAME_MAX_LENGTH, type CatalogBriefMixAlternative } from '../readBriefMixAlternatives';
import { type CatalogBriefMixIntent } from '../readBriefMixIntent';

import { partitionOpposingVibeQualities } from './partitionOpposingVibeQualities';
import { readContestedVibeCharacters } from './readContestedVibeCharacters';
import { readOpposingVibeQualities } from './readOpposingVibeQualities';
import { readVibeRunCandidates } from './readVibeRunCandidates';
import { withBriefRoleContext } from './withBriefRoleContext';

type MixDescriptor = CatalogBriefMixIntent['requestedDescriptors'][number];

/**
 * The readings a single selection stands for when the requested characters' recipes pull one metric
 * band of one target both ways, so the pooled run could never fit: each reading is a set of
 * characters whose recipes oppose nothing, named by the characters it keeps apart from the other
 * readings, so neutral characters never lengthen a name. None when nothing opposes or the
 * characters need more readings than a card offers. The readings are inert; the caller still holds
 * each to the check a provider's reading meets.
 */
export function readOpposingBriefAlternatives(input: {
    prompt: string;
    context: ProjectContext;
    brief: ProjectContextProductionBrief;
    mixIntent: CatalogBriefMixIntent;
}): CatalogBriefMixAlternative[] {
    const requestedDescriptors: readonly MixDescriptor[] = input.mixIntent.requestedDescriptors;
    if (requestedDescriptors.length < 2) {
        return [];
    }
    const protections = readExplicitProtections(input.prompt, withBriefRoleContext(input.context, input.brief));
    if (protections.unresolved.length > 0 || protections.unreadHeldClauses.length > 0) {
        return [];
    }
    const candidate = readVibeRunCandidates(
        { context: input.context, brief: input.brief, descriptors: requestedDescriptors },
        getMixRecipeCatalog(),
        protections.protectedTrackIds
    );
    const opposing = readOpposingVibeQualities(candidate.plan.batches);
    const readings = partitionOpposingVibeQualities(requestedDescriptors, opposing);
    if (readings === null) {
        return [];
    }
    const contested = readContestedVibeCharacters(requestedDescriptors, opposing);
    const alternatives = readings.map((characters) => ({
        name: characters.filter((character) => contested.includes(character)).join(' and '),
        requestedDescriptors: requestedDescriptors.filter((descriptor) => characters.includes(descriptor)),
    }));
    if (alternatives.some((alternative) => alternative.name.length > BRIEF_ALTERNATIVE_NAME_MAX_LENGTH)) {
        return [];
    }
    return alternatives;
}
