import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES } from '../../models/SemanticCommandList';

import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { CLOSER_WORDS, PROTECTION_VERB, STAY_VERB } from './readProtectionSlots';
import { readRoleFamilyWords } from './roleFamilyWords';

const REST_NAMES = String.raw`(?:(?:everything|everyone|everybody|anything)(?:\s+else)?|the\s+rest|(?:all\s+)?the\s+others?|all(?:\s+others?)?)`;
const EXCEPTION = String.raw`(?:but|besides|except(?:\s+for)?|other\s+than|apart\s+from)`;
const KEPT_STATE = String.raw`(?:as-is|${CLOSER_WORDS})`;

/** A project name the masking replaced, a quotation whose words are blanked, or a role family word. */
const EXCEPTED_NAME = [
    `${PROJECT_REFERENCE_MASK_GLYPH}+`,
    String.raw`["'“‘]\s+["'”’]`,
    ...SEMANTIC_COMMAND_LIST_ROLE_FAMILIES.flatMap(readRoleFamilyWords),
].join('|');
const EXCEPTED_ITEM = String.raw`(?:the\s+)?(?:${EXCEPTED_NAME})(?:\s+tracks?)?`;
/** Nothing but names may stand between the exception word and the state, so no instruction is swallowed. */
const EXCEPTED_LIST = String.raw`${EXCEPTED_ITEM}(?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)${EXCEPTED_ITEM})*`;

const EXCEPTED_REST_CLAUSES = [
    // "keep the rest as-is": the hyphenated closer is no closing word of the closed forms.
    String.raw`\b${PROTECTION_VERB}\s+${REST_NAMES}\s+as-is\b`,
    // "leave everything but Vocals alone", "keep the others besides Vocals unchanged".
    String.raw`\b${PROTECTION_VERB}\s+${REST_NAMES}\s+${EXCEPTION}\s+${EXCEPTED_LIST}\s+${KEPT_STATE}\b`,
    // "everything besides Vocals stays unchanged".
    String.raw`\b${REST_NAMES}\s+${EXCEPTION}\s+${EXCEPTED_LIST}\s+${STAY_VERB}\s+${KEPT_STATE}\b`,
].map((source) => new RegExp(source, 'giu'));

/**
 * Closed preservation clauses that name the rest of the mix with an exception, or in a closer the closed
 * forms do not read, split into pieces no member reads. A protection must never be dropped, so each is
 * reported unresolved, whatever else the request reads. `masked` is the request with project names and
 * quotations blanked, `prompt` the original.
 */
export function addExceptedRestProtection<Result extends { unresolved: string[] }>(
    reading: Result,
    prompt: string,
    masked: string,
    readsRestOfMix: boolean
): Result {
    if (!readsRestOfMix) {
        return reading;
    }
    const clauses = EXCEPTED_REST_CLAUSES.flatMap((pattern) =>
        Array.from(masked.matchAll(pattern), (match) => prompt.slice(match.index, match.index + match[0].length))
    );
    return { ...reading, unresolved: [...new Set([...reading.unresolved, ...clauses])] };
}
