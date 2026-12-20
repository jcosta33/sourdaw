import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { PROMPT_CLAUSE_SEPARATOR } from './getPromptClauses';
import { isCommandlessObjectClause } from './isCommandlessObjectClause';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { maskObjectNames } from './maskObjectNames';
import { maskQuotedLabels } from './maskQuotedLabels';
import { type ActionClause, type ActionPromptScope } from './promptScope';
import { readStatedQuantities } from './readStatedQuantities';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type ReadActionClauseInput = {
    prompt: string;
    actionScope: ActionPromptScope;
    catalog: GroundingCatalog;
    context: ProjectContext;
};

/** A full stop inside a figure ("2.5 beats") ends no sentence. */
const SENTENCE_END = /[.;!?\n](?!\d)/u;

/**
 * Where the tail stops: before the next clause opening on a command of any action, which states its own values,
 * or naming an object with no command of its own, whose values are that object's.
 */
function findTailEnd(sentence: string, catalog: GroundingCatalog): number {
    const separators = [...sentence.matchAll(PROMPT_CLAUSE_SEPARATOR)];
    for (const [index, separator] of separators.entries()) {
        const clauseStart = separator.index + separator[0].length;
        const clause = sentence.slice(clauseStart, separators[index + 1]?.index ?? sentence.length);
        if (
            isExplicitCommandClause(sentence.slice(clauseStart), catalog) ||
            isCommandlessObjectClause(clause, catalog)
        ) {
            return separator.index;
        }
    }
    return sentence.length;
}

function getTailEnd(tail: string, catalog: GroundingCatalog): number {
    const sentence = tail.slice(0, SENTENCE_END.exec(tail)?.index ?? tail.length);
    return findTailEnd(sentence, catalog);
}

/**
 * A request often states a value after the clause carrying its command ("insert time at bar 5, 2 bars"),
 * so the clause runs on to the sentence end, the next command or the next clause naming an object with no
 * command. Object names and quoted labels are masked, so a figure inside a name never states a value.
 */
function getActionClauseText(input: ReadActionClauseInput): string {
    const { prompt, actionScope, catalog, context } = input;
    const ownText = maskQuotedLabels(actionScope.masked);
    const scopeStart = prompt.indexOf(actionScope.text);
    if (scopeStart < 0) {
        return ownText;
    }
    const tail = maskQuotedLabels(maskObjectNames(prompt, context, [])).slice(scopeStart + actionScope.text.length);
    return ownText + tail.slice(0, getTailEnd(tail, catalog));
}

/** The one reader of the quantities and units an action's own clause states. */
export function readActionClause(input: ReadActionClauseInput): ActionClause {
    const text = getActionClauseText(input);
    return { text, quantities: readStatedQuantities(text) };
}
