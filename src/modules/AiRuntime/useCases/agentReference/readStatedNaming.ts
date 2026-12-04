import { type ProjectContext } from '../../models/ProjectContext';

import { type AgentReferenceNameForms } from './findAgentReferenceNameSpans';
import { getAgentReferenceCandidates } from './getAgentReferenceCandidates';
import { getBestAgentReferenceNameRanges, type AgentReferenceNamedRange } from './getBestAgentReferenceNameRanges';
import { listAgentReferenceCandidateNames } from './listAgentReferenceCandidateNames';
import { resolveAgentReference, type ResolveAgentReferenceInput } from './resolveAgentReference';

/** A request states a name in its ordinary forms: "the vocal" states Vocals. */
export const STATED_NAME_FORMS: AgentReferenceNameForms = 'with-number-forms';

/**
 * The shared resolver's reading of what the text names by literal id or whole name, and the ranges
 * of the text that state each whole name, as the resolver's own best-reading rule keeps them, every
 * name the resolver reads an object by included (a device by its type's name and the name the user
 * gave it).
 */
export function readStatedNaming(
    text: string,
    capability: ResolveAgentReferenceInput['capability'],
    context: ProjectContext,
    dependencyId?: string
): { ids: string[]; nameRanges: AgentReferenceNamedRange[] } {
    const named = resolveAgentReference({
        prompt: text,
        assertedId: undefined,
        capability,
        context,
        dependencyId,
        naming: STATED_NAME_FORMS,
    }).candidates.filter((candidate) =>
        candidate.evidence.some((evidence) => evidence === 'literal-id' || evidence === 'exact-name')
    );
    const namedByNameIds = new Set(
        named.filter((candidate) => candidate.evidence.includes('exact-name')).map((candidate) => candidate.id)
    );
    const namedByName = getAgentReferenceCandidates({ prompt: text, capability, context, dependencyId }).filter(
        (candidate) => namedByNameIds.has(candidate.id)
    );
    return {
        ids: named.map((candidate) => candidate.id),
        nameRanges: getBestAgentReferenceNameRanges(
            text,
            listAgentReferenceCandidateNames(namedByName),
            STATED_NAME_FORMS
        ),
    };
}
