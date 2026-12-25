import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import {
    AS,
    CLAUSE_END,
    FROM,
    holdingKeep,
    IN_CLAUSE_CHARACTER,
    JOINED_CLAUSE_END,
    KEEP,
    KEEP_VERBS,
    LINKING_VERB,
    LIST_JOIN,
    NEGATION,
    NOT_PERMITTED,
    OBJECT_MEMBER,
    OBJECT_MEMBERS,
    STOP_VERB,
    TERM_JOIN,
    WORD_CHARACTER,
} from './constraintClauseWords';
import { DIRECTION, DYNAMIC_TERM, UNMEASURED_COMPARATIVE, WORD_END } from './constraintDirections';
import { normalizePhrase } from './normalizePhrase';
import { HYPHEN_OR_SPACE, words } from './words';

/**
 * At most four words, so a quality later in the request never reads as this clause's object, and never
 * "from", after which a keep names the move it prevents ("keep the mix from getting wider").
 */
const QUALITY_OBJECT_WORD = String.raw`(?!${FROM}\b)${WORD_CHARACTER}+`;
const QUALITY_OBJECT = String.raw`(?<object>${OBJECT_MEMBERS}|(?:${QUALITY_OBJECT_WORD}\s+){0,3}?${QUALITY_OBJECT_WORD})`;
/** A kept term may stand behind a linking verb or "as": "keep the vocal sounding bright", "as dynamic". */
const TERM_LEAD = String.raw`(?:(?:${LINKING_VERB}|${AS})\s+)?`;
/** A keep, stop or prevent, which names after "from" the move it prevents: "keep the mix from …". */
export const PREVENTING_VERB = String.raw`${NOT_PERMITTED}\b(?:${KEEP}|${STOP_VERB})`;
/**
 * What a keep, stop or prevent names before "from" when the quality it prevents is no measured one: an
 * object list, or any other words of its own clause ("them", "every track", "all of it"). Such a quality
 * is quoted unsupported and never measured, so its object is never resolved.
 */
const PREVENTED_QUALITY_OBJECT = String.raw`(?<object>${OBJECT_MEMBERS}|${IN_CLAUSE_CHARACTER}+?)`;
export const CONTINUATION_OBJECT_CHARACTER = String.raw`(?:(?!\b(?:${KEEP_VERBS}|${STOP_VERB}|${NEGATION})${WORD_END})${IN_CLAUSE_CHARACTER})`;

export type QualityPattern = {
    /** The pattern of the terms a kept quality holds, which the net reads its keeps with too. */
    terms: string;
    pattern: RegExp;
    prevented: RegExp;
    continuation: RegExp;
    preventedContinuation: RegExp;
    termPattern: RegExp;
    descriptorOf: (term: string) => string | undefined;
};

/**
 * A kept quality: a catalog term, or "dynamic", which no recipe produces but a crest factor measures.
 * Further terms joined by "and", "but" or commas share the object ("keep the vocal intimate and
 * dynamic"), and are read only when the clause ends after them, so "and warm up the drums" is not one.
 * A later object with its own term continues the keep ("keep the vocal warm and the drums bright"),
 * while one with a direction asks for a move and continues nothing ("and the mix wider").
 */
function buildQualityPattern(): QualityPattern {
    const catalog = getMixRecipeCatalog();
    const entries = [
        ...catalog.descriptors.flatMap((descriptor) =>
            catalog.descriptorTerms[descriptor].map((term) => ({ term, descriptor }))
        ),
        { term: DYNAMIC_TERM, descriptor: DYNAMIC_TERM },
    ];
    const terms = words(
        entries.map((entry) => entry.term),
        HYPHEN_OR_SPACE
    );
    const term = String.raw`${terms}${WORD_END}`;
    const more = String.raw`(?<more>(?:${TERM_JOIN}(?:${AS}\s+)?${term})+${JOINED_CLAUSE_END})?`;
    const pattern = new RegExp(
        String.raw`\b${holdingKeep(terms)}\s+${QUALITY_OBJECT}\s+${TERM_LEAD}(?<term>${term})${more}`,
        'dgiu'
    );
    // The words of the move stand between "from" and the quality: "from getting muddy", "from losing the punch",
    // and any unmeasured comparative chained before it ("from getting punchier or sounding thin").
    const preventedWords = String.raw`(?:\s+${QUALITY_OBJECT_WORD}){1,2}?\s+(?:${UNMEASURED_COMPARATIVE}${LIST_JOIN}(?:${QUALITY_OBJECT_WORD}\s+){0,2})?`;
    const prevented = new RegExp(
        String.raw`${PREVENTING_VERB}\s+(?=\S)${PREVENTED_QUALITY_OBJECT}\s+${FROM}${preventedWords}${TERM_LEAD}(?!${DIRECTION})(?<term>${term})${more}`,
        'dgiu'
    );
    const continuation = new RegExp(
        String.raw`${TERM_JOIN}(?<object>${OBJECT_MEMBER})\s+${TERM_LEAD}(?!${DIRECTION})(?<term>${term})${more}${CLAUSE_END}`,
        'dyiu'
    );
    const preventedContinuation = new RegExp(
        String.raw`${LIST_JOIN}(?:(?<object>${OBJECT_MEMBERS}|${CONTINUATION_OBJECT_CHARACTER}+?)\s+)?${FROM}${preventedWords}${TERM_LEAD}(?!${DIRECTION})(?<term>${term})${more}${JOINED_CLAUSE_END}`,
        'dyiu'
    );
    const descriptorOf = (candidate: string): string | undefined => {
        const normalized = normalizePhrase(candidate.replaceAll('-', ' '));
        return entries.find((entry) => entry.term.replaceAll('-', ' ') === normalized)?.descriptor;
    };
    return {
        terms,
        pattern,
        prevented,
        continuation,
        preventedContinuation,
        termPattern: new RegExp(term, 'giu'),
        descriptorOf,
    };
}

let qualityPattern: QualityPattern | undefined;

/** The kept-quality patterns, built from the catalog's terms the first time a request needs them. */
export function readQualityPattern(): QualityPattern {
    qualityPattern ??= buildQualityPattern();
    return qualityPattern;
}
