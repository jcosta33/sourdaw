import {
    getExecutableAppActionGroundingRules,
    type getExecutableAppActionGroundingCatalog,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { type ActionClause, type ActionPromptScope } from './promptScope';
import { readActionClause } from './readActionClause';
import { readClauseTimePhrases, type ClauseTimePhrase } from './readClauseTimePhrases';

const TIME_PHRASE_LABELS: Readonly<Record<ClauseTimePhrase, string>> = {
    'beat-position': 'a beat position',
    'bar-position': 'a bar position',
    'beat-range': 'a range of beats',
    'bar-range': 'a range of bars',
    'beat-count': 'a count of beats',
    'bar-count': 'a count of bars',
    section: 'a section or marker',
};

/**
 * The refusal of a clause stating a kind of time phrase the action does not declare, or null when every phrase
 * it states is one the action can honour. An action that cannot place its effect in time must not quietly
 * widen "in bars 1 to 8" or "for the chorus" to the whole project.
 */
export function refuseUndeclaredTimePhrases(
    declared: readonly ClauseTimePhrase[],
    clause: ActionClause,
    placeNames: readonly string[]
): string | null {
    const undeclared = readClauseTimePhrases(clause, placeNames).find((phrase) => !declared.includes(phrase));
    if (undeclared === undefined) {
        return null;
    }
    return `The request states ${TIME_PHRASE_LABELS[undeclared]} this command cannot honour`;
}

type DeclaredTimeQualifierInput = {
    actionName: string;
    actionScope: ActionPromptScope;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
    prompt: string;
};

function getPlaceNames(context: ProjectContext): string[] {
    return [...(context.sections ?? []), ...(context.markers ?? [])].map((place) => place.name);
}

/** The time guard for an action that declares the time phrases it can honour; null for any other action. */
export function groundDeclaredTimeQualifiers({
    actionName,
    actionScope,
    catalog,
    context,
    prompt,
}: DeclaredTimeQualifierInput): string | null {
    const declared = getExecutableAppActionGroundingRules(actionName)?.timeQualifiers;
    if (declared === undefined) {
        return null;
    }
    const clause = actionScope.actionClause ?? readActionClause({ prompt, actionScope, catalog });
    return refuseUndeclaredTimePhrases(declared, clause, getPlaceNames(context));
}
