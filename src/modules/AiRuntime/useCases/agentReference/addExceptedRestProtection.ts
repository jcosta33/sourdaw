import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES } from '../../models/SemanticCommandList';

import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { type Accumulator } from './protectionAccumulator';
import { CLOSER_WORDS, PROTECTION_VERB, STAY_VERB, type Range, type Slot } from './readProtectionSlots';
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
const CLOSES_ASIDE = String.raw`(?:\s*\)\s*|\s*,\s*|\s+)`;
const EXCEPTION = String.raw`(?:but|besides|except(?:\s+for)?|other\s+than|apart\s+from)`;
const KEPT_STATE = String.raw`(?:as-is|${CLOSER_WORDS})`;

const ROLE_WORDS = SEMANTIC_COMMAND_LIST_ROLE_FAMILIES.flatMap(readRoleFamilyWords).join('|');
/** A project name the masking replaced, or a quotation whose words are blanked. */
const MASKED_NAME = String.raw`${PROJECT_REFERENCE_MASK_GLYPH}+|["'“‘]\s+["'”’]`;
function listOf(word: string): string {
    const item = String.raw`(?:the\s+)?(?:${word})(?:\s+tracks?)?`;
    return String.raw`${item}(?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)${item})*`;
}

/** Nothing but names may stand between the exception word and the state, so no instruction is swallowed. */
const EXCEPTED_LIST = listOf(`${MASKED_NAME}|${ROLE_WORDS}`);
/** Each thing a clause excepts: a name, or a role family word, which names no one track. */
const EXCEPTED_THING = new RegExp(String.raw`${MASKED_NAME}|\b(?:${ROLE_WORDS})\b`, 'giu');

const EXCEPTED_REST_CLAUSES = [
    // "keep the rest as-is": the hyphenated closer is no closing word of the closed forms.
    String.raw`\b${PROTECTION_VERB}\s+${REST_NAMES}\s+as-is\b`,
    // "leave everything but Vocals alone", "keep the others besides Vocals unchanged".
    String.raw`\b${PROTECTION_VERB}\s+${REST_NAMES}${OPENS_ASIDE}${EXCEPTION}\s+${EXCEPTED_LIST}${CLOSES_ASIDE}${KEPT_STATE}\b`,
    // "everything besides Vocals stays unchanged".
    String.raw`\b${REST_NAMES}${OPENS_ASIDE}${EXCEPTION}\s+${EXCEPTED_LIST}${CLOSES_ASIDE}${STAY_VERB}\s+${KEPT_STATE}\b`,
].map((source) => new RegExp(source, 'giu'));

/**
 * All that may follow a collective protection: an exception of names, then courtesy and punctuation. It allows
 * rather than looks for, so no instruction after a protection goes unjudged.
 */
const REQUEST_END = new RegExp(
    String.raw`^(?:[\s,(]*\b(?:${EXCEPTION}|but\s+not|excluding)\s+${listOf(MASKED_NAME)})?(?:[\s,.;:!?()…\-–—]|\b(?:please|thanks|thank\s+you)\b)*$`,
    'iu'
);

/** Where `masked` states the rest of the mix with an exception, or in a closer the closed forms do not read. */
function readExceptedRestRanges(masked: string): Range[] {
    return EXCEPTED_REST_CLAUSES.flatMap((pattern) =>
        Array.from(masked.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length }))
    );
}

type ProjectReference = Range & { denotes: ReadonlySet<string> };

/** An excepted clause whose every exception is a track, with the tracks it leaves out. */
export type ExceptedRest = Range & { exceptedTrackIds: ReadonlySet<string> };

/** The tracks a clause excepts, or null when something it excepts resolves to no track. */
function readExceptedTrackIds(
    masked: string,
    clause: Range,
    references: readonly ProjectReference[],
    trackIds: ReadonlySet<string>
): Set<string> | null {
    const excepted = new Set<string>();
    for (const thing of masked.slice(clause.start, clause.end).matchAll(EXCEPTED_THING)) {
        const start = clause.start + thing.index;
        const end = start + thing[0].length;
        const overlapping = references.filter((reference) => reference.start < end && reference.end > start);
        const named = overlapping
            .flatMap((reference) => Array.from(reference.denotes))
            .filter((id) => trackIds.has(id));
        if (named.length === 0) {
            return null;
        }
        for (const id of named) {
            excepted.add(id);
        }
    }
    return excepted;
}

/**
 * The excepted clauses that can be read as the rest of the mix. One excepting a role or an unknown name is
 * left to the reading its pieces get on their own.
 */
function readResolvedExceptedRest(
    masked: string,
    references: readonly ProjectReference[],
    trackIds: ReadonlySet<string>
): ExceptedRest[] {
    return readExceptedRestRanges(masked).flatMap((clause) => {
        const exceptedTrackIds = readExceptedTrackIds(masked, clause, references, trackIds);
        return exceptedTrackIds === null ? [] : [{ ...clause, exceptedTrackIds }];
    });
}

/**
 * Whether a slot is a piece of the clause that a closing word closes on its own ("Vocals unchanged" cut from
 * "keep everything but Vocals unchanged"), which would protect the very track the clause leaves out.
 */
function isClosedPieceOf(slot: Slot, clause: Range): boolean {
    return (
        slot.lead === null &&
        slot.start >= clause.start &&
        slot.closerRange !== null &&
        slot.closerRange.end <= clause.end
    );
}

export const exceptedRestClauses = {
    read: readExceptedRestRanges,
    readResolved: readResolvedExceptedRest,
    isClosedPieceOf,
    endsRequest: (tail: string) => REQUEST_END.test(tail),
} as const;

/** Keeps every track of the rest of the mix that the clause does not except. */
export function addExceptedRestProtection(
    found: Accumulator,
    clause: ExceptedRest,
    restTrackIds: readonly string[]
): void {
    for (const trackId of restTrackIds.filter((id) => !clause.exceptedTrackIds.has(id))) {
        found.wholeTrackIds.add(trackId);
    }
}
