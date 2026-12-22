import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES } from '../../models/SemanticCommandList';

import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { CLOSER_WORDS, PROTECTION_VERB, STAY_VERB, protectionSlots } from './readProtectionSlots';
import { readRoleFamilyWords } from './roleFamilyWords';

const REST_NAMES = `(?:${[
    String.raw`everything\s+in\s+the\s+mix`,
    String.raw`(?:everything|everyone|everybody|anything)(?:\s+else)?`,
    String.raw`the\s+rest(?:\s+of\s+the\s+(?:mix|tracks))?`,
    String.raw`every(?:\s+other)?\s+(?:track|channel)`,
    String.raw`(?:all\s+(?:the\s+)?(?:other\s+)?|the\s+other\s+)(?:tracks|channels)`,
    String.raw`(?:all\s+)?the\s+others?`,
    String.raw`all(?:\s+others?)?`,
].join('|')})`;
/** An exception may be set off from what it excepts by a comma or brackets ("everything (but Vocals) alone"). */
const OPENS_ASIDE = String.raw`(?:\s*[,(]\s*|\s+)`;
/** After a comma `be` opens a new remark ("..., be subtle") and closes nothing. */
const CLOSES_ASIDE = String.raw`(?:\s*\)\s*|\s*,\s*(?!be\b)|\s+)`;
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
    String.raw`\b${PROTECTION_VERB}\s+${REST_NAMES}${OPENS_ASIDE}${EXCEPTION}\s+${EXCEPTED_LIST}${CLOSES_ASIDE}${KEPT_STATE}\b`,
    // "everything besides Vocals stays unchanged".
    String.raw`\b${REST_NAMES}${OPENS_ASIDE}${EXCEPTION}\s+${EXCEPTED_LIST}${CLOSES_ASIDE}${STAY_VERB}\s+${KEPT_STATE}\b`,
].map((source) => new RegExp(source, 'giu'));

/** Where `masked` states the rest of the mix with an exception, or in a closer the closed forms do not read. */
function readExceptedRestRanges(masked: string): Array<{ start: number; end: number }> {
    return EXCEPTED_REST_CLAUSES.flatMap((pattern) =>
        Array.from(masked.matchAll(pattern))
            .filter((match) => protectionSlots.closerEndsItsClause(masked, match.index + match[0].length, match[0]))
            .map((match) => ({ start: match.index, end: match.index + match[0].length }))
    );
}

export const exceptedRestClauses = { read: readExceptedRestRanges } as const;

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
    const clauses = readExceptedRestRanges(masked).map(({ start, end }) => prompt.slice(start, end));
    return { ...reading, unresolved: [...new Set([...reading.unresolved, ...clauses])] };
}
