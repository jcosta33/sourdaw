import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { LEVEL_CONTROL_WORDS } from '../protectionObjectForms';
import { refinementCourtesy } from '../refinementCourtesy';

import { AMOUNT_QUALIFIER_PHRASES } from './amountQualifierWords';
import {
    ABSOLUTE_CONNECTORS,
    ARTICLES,
    LEVEL_DIRECTION_WORDS,
    LOUDER_SCOPE_PHRASES,
    QUIETER_SCOPE_PHRASES,
    SOURCE_CONNECTORS,
} from './classifyPromptDecibelFigures';
import { REFERENCE_PLACEHOLDER } from './findReferencedIntentPhrase';
import { getClauseIntentVocabulary } from './getClauseIntentVocabulary';
import { getStatedDecibelLevelForms } from './getStatedDecibelLevelForms';
import { LEVEL_CARRIER_VERBS } from './levelClauseWords';
import { splitPhraseWords } from './splitPhraseWords';

type GroundingCatalogEntry = ReturnType<typeof getExecutableAppActionGroundingCatalog>[number];

/**
 * The words a level clause of this action may state beside its target and figure: its own intent and
 * level phrases, the level nouns, the carriers, the figure's connectors and direction words, articles,
 * the words that qualify an amount or close a request, and courtesy. The intent vocabulary is the one
 * the clause's intent was resolved from, so no action gains a word by being read here.
 */
export function getLevelClauseWords(entry: GroundingCatalogEntry, masked: string): ReadonlySet<string> {
    const vocabulary = getClauseIntentVocabulary(entry, getStatedDecibelLevelForms(masked), undefined);
    const phrases = [
        ...vocabulary.phrases,
        ...vocabulary.referencedPhrases.map((phrase) => phrase.replaceAll(REFERENCE_PLACEHOLDER, ' ')),
        ...QUIETER_SCOPE_PHRASES,
        ...LOUDER_SCOPE_PHRASES,
        ...AMOUNT_QUALIFIER_PHRASES,
        ...refinementCourtesy.strict,
    ];
    return new Set([
        ...splitPhraseWords(phrases),
        ...LEVEL_CONTROL_WORDS,
        ...LEVEL_CARRIER_VERBS,
        ...LEVEL_DIRECTION_WORDS,
        ...ABSOLUTE_CONNECTORS,
        ...SOURCE_CONNECTORS,
        ...ARTICLES,
    ]);
}
