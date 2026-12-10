import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { PROMPT_CLAUSE_SEPARATOR } from './getPromptClauses';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { maskQuotedLabels } from './maskQuotedLabels';
import { type ActionClause, type ActionPromptScope } from './promptScope';
import { readNamedChordParts, type ChordVocabulary } from './readNamedChordParts';
import { readStatedQuantities } from './readStatedQuantities';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type ReadActionClauseInput = {
    prompt: string;
    actionScope: ActionPromptScope;
    catalog: GroundingCatalog;
    /** The chord vocabulary to read roots and qualities in; `null` reads none. */
    chordVocabulary: ChordVocabulary | null;
};

const NO_CHORD_PARTS = { roots: [], qualities: [] };

/** A full stop inside a figure ("2.5 beats") ends no sentence. */
const SENTENCE_END = /[.;!?\n](?!\d)/u;
const NEXT_CHORD = /\bchords?\b/iu;

/** Where the next clause opening on a command of any action starts. */
function findNextCommandStart(sentence: string, catalog: GroundingCatalog): number {
    for (const separator of sentence.matchAll(PROMPT_CLAUSE_SEPARATOR)) {
        const clauseStart = separator.index + separator[0].length;
        if (isExplicitCommandClause(sentence.slice(clauseStart), catalog)) {
            return separator.index;
        }
    }
    return sentence.length;
}

function getTailEnd(tail: string, catalog: GroundingCatalog): number {
    const sentence = tail.slice(0, SENTENCE_END.exec(tail)?.index ?? tail.length);
    const nextChord = NEXT_CHORD.exec(sentence)?.index ?? sentence.length;
    return Math.min(nextChord, findNextCommandStart(sentence, catalog));
}

/**
 * A request often states a value after the clause carrying its command ("add a chord at beat 8, F minor,
 * 2 beats long"), so the clause runs on to the sentence end, the next command or the next chord, which
 * states its own values. Quoted labels are masked, so a figure, note letter or quality word inside a
 * name never states a value.
 */
function getActionClauseText(prompt: string, actionScope: ActionPromptScope, catalog: GroundingCatalog): string {
    const ownText = maskQuotedLabels(actionScope.masked);
    const scopeStart = prompt.indexOf(actionScope.text);
    if (scopeStart < 0) {
        return ownText;
    }
    const tail = maskQuotedLabels(prompt).slice(scopeStart + actionScope.text.length);
    return ownText + tail.slice(0, getTailEnd(tail, catalog));
}

/** The one reader of the quantities, units, chord roots and chord qualities an action's own clause states. */
export function readActionClause({
    prompt,
    actionScope,
    catalog,
    chordVocabulary,
}: ReadActionClauseInput): ActionClause {
    const text = getActionClauseText(prompt, actionScope, catalog);
    const chordParts = chordVocabulary === null ? NO_CHORD_PARTS : readNamedChordParts(text, chordVocabulary);
    return { text, quantities: readStatedQuantities(text), ...chordParts };
}
