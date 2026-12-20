import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES } from '../../models/SemanticCommandList';

import { escapeRegExp } from './groundingStrategies/escapeRegExp';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { PHRASED_ROLES } from './phrasedRoles';
import { readRoleFamilyWords } from './roleFamilyWords';

function escapeForPattern(text: string): string {
    return escapeRegExp(text).replaceAll(/\s+/gu, String.raw`\s+`);
}

/**
 * A role family word in either number, or one canonical role phrase, as the role-family protection reader owns them
 * (`readRoleFamilyWords`, `PHRASED_ROLES`). The match is lexical: a stretch naming a family names a protection object
 * whether or not a track resolves, since over-refusing a held word is the accepted fail-safe.
 */
export const ROLE_FAMILY_NAME = new RegExp(
    String.raw`\b(?:${[
        ...SEMANTIC_COMMAND_LIST_ROLE_FAMILIES.flatMap(readRoleFamilyWords).map(escapeForPattern),
        ...PHRASED_ROLES.map((role) => `${escapeForPattern(role)}s?`),
    ].join('|')})\b`,
    'iu'
);

/**
 * Whether `masked` from `start` to `end` names a protection object: a project name the masking blanked, or a role
 * family member ("the drums", "all the drum tracks", "the backing vocals"). Every exemption asks this one question, so
 * none silences a held word whose protection names an object.
 */
export function namesObject(masked: string, start: number, end: number): boolean {
    const stretch = masked.slice(start, end);
    return stretch.includes(PROJECT_REFERENCE_MASK_GLYPH) || ROLE_FAMILY_NAME.test(stretch);
}
