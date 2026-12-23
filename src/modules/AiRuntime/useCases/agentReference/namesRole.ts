import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES } from '../../models/SemanticCommandList';

import { findNamedRoleFamilies } from './findNamedRoleFamilies';
import { PHRASED_ROLES } from './phrasedRoles';
import { statesPhrase } from './statesPhrase';

/** Whether a family word heads its phrase or modifies the next word: "the drums", "the drum tracks". */
function statesRoleFamily(masked: string): boolean {
    const uses = findNamedRoleFamilies(masked, SEMANTIC_COMMAND_LIST_ROLE_FAMILIES);
    return uses.named.length > 0 || uses.modifying.length > 0;
}

/**
 * Whether text with every object name masked states a role, in either number: a canonical role phrase
 * ("the lead vocal") or a role family word ("the drums", "the drum tracks").
 */
export function namesRole(masked: string): boolean {
    return PHRASED_ROLES.some((role) => statesPhrase(masked, role)) || statesRoleFamily(masked);
}
