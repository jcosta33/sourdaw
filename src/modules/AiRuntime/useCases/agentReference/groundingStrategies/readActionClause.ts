import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { PROMPT_CLAUSE_SEPARATOR } from './getPromptClauses';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { maskQuotedLabels } from './maskQuotedLabels';
import { type ActionClause, type ActionPromptScope } from './promptScope';
import { readStatedQuantities } from './readStatedQuantities';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type ReadActionClauseInput = {
    prompt: string;
    actionScope: ActionPromptScope;
    catalog: GroundingCatalog;
};

/** A full stop inside a figure ("2.5 beats") ends no sentence. */
const SENTENCE_END = /[.;!?\n](?!\d)/u;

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
    return findNextCommandStart(sentence, catalog);
}

/**
 * A request often states a value after the clause carrying its command ("insert time at bar 5, 2 bars"),
 * so the clause runs on to the sentence end or the next command, which states its own values. Quoted
 * labels are masked, so a figure inside a name never states a value.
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

/** The one reader of the quantities and units an action's own clause states. */
export function readActionClause({ prompt, actionScope, catalog }: ReadActionClauseInput): ActionClause {
    const text = getActionClauseText(prompt, actionScope, catalog);
    return { text, quantities: readStatedQuantities(text) };
}
