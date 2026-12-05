import { type SemanticCommandListRoleFamily } from '../../models/SemanticCommandList';
import { CANONICAL_ROLE_TO_RECIPE_ROLE } from '../canonicalRoleFamilies';

import { findAgentReferenceNameSpans, type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { findNamedRoleFamilies } from './findNamedRoleFamilies';
import { PHRASED_ROLES } from './phrasedRoles';
import { STATED_NAME_FORMS } from './readStatedNaming';

/** The phrased roles holding their family's own word in a longer phrase: "lead vocal". */
const NARROWER_ROLES = PHRASED_ROLES.filter((role) => {
    const family = CANONICAL_ROLE_TO_RECIPE_ROLE[role];
    return family !== null && role.includes(' ') && findNamedRoleFamilies(role, [family]).named.includes(family);
});

/** Where the text states a narrower role of one of the families, in either number: "the lead vocal". */
export function findNarrowerRoleSpans(
    text: string,
    families: readonly SemanticCommandListRoleFamily[]
): (AgentReferenceTextRange & { role: string })[] {
    return NARROWER_ROLES.filter((role) => {
        const family = CANONICAL_ROLE_TO_RECIPE_ROLE[role];
        return family !== null && families.includes(family);
    }).flatMap((role) =>
        findAgentReferenceNameSpans(text, role, STATED_NAME_FORMS, []).map((span) => ({ ...span, role }))
    );
}
