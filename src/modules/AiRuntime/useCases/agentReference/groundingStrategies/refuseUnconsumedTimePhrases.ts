import {
    getExecutableAppActionGroundingRules,
    type getExecutableAppActionGroundingCatalog,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { attributeTimePhrases, type TimePhraseClaim } from './attributeTimePhrases';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import {
    TIME_PHRASE_LABELS,
    type FigureBinding,
    type RequestTimePhrase,
    type TimePhraseBinding,
} from './requestTimePhrase';

type TimePhraseGuardInput = {
    actionName: string;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
    prompt: string;
};

/** The action a guard call answers for, and the actions the request's clauses command. */
type FigureScope = {
    actionName: string;
    commandedActions: ReadonlySet<string>;
};

/** How a request writes each form of figure an action can declare, in compatibility form: a meter as "3/4". */
const FIGURE_FORMS: Readonly<Record<FigureBinding['form'], RegExp>> = {
    meter: /^\d{1,2}\s*[/⁄]\s*\d{1,2}$/u,
};

function describePhrase(phrase: RequestTimePhrase): string {
    return `"${phrase.text}", ${TIME_PHRASE_LABELS[phrase.kind]}`;
}

/** "a, b or c". */
function joinAlternatives(labels: readonly string[]): string {
    const last = labels.at(-1) ?? '';
    return labels.length <= 1 ? last : `${labels.slice(0, -1).join(', ')} or ${last}`;
}

function describeBinding({ argument, kinds }: TimePhraseBinding): string {
    return `${argument} takes only ${joinAlternatives(kinds.map((kind) => TIME_PHRASE_LABELS[kind]))}`;
}

function describeUnhonoured(phrase: RequestTimePhrase, bindings: readonly TimePhraseBinding[]): string {
    const refusal = `The request states ${describePhrase(phrase)}, which this command cannot honour`;
    return bindings.length === 0 ? refusal : [refusal, ...bindings.map(describeBinding)].join('; ');
}

function describeUnclaimed(phrase: RequestTimePhrase): string {
    return `The request states ${describePhrase(phrase)}, which no command in it consumes`;
}

function findBinding(phrase: RequestTimePhrase, bindings: readonly TimePhraseBinding[]): TimePhraseBinding | null {
    return bindings.find((binding) => binding.kinds.some((kind) => kind === phrase.kind)) ?? null;
}

/** The refusal of one command clause's phrases: one this command cannot bind, or two bound to one argument. */
function refuseClausePhrases(
    phrases: readonly RequestTimePhrase[],
    bindings: readonly TimePhraseBinding[]
): string | null {
    const unbound = phrases.find((phrase) => findBinding(phrase, bindings) === null);
    if (unbound !== undefined) {
        return describeUnhonoured(unbound, bindings);
    }
    for (const binding of bindings) {
        const [first, second] = phrases.filter((phrase) => findBinding(phrase, bindings) === binding);
        if (first !== undefined && second !== undefined) {
            return `The request states "${first.text}" and "${second.text}" for ${binding.argument}, which takes exactly one`;
        }
    }
    return null;
}

/**
 * Whether no command answers for a claim: it belongs to no command clause, or, while a clause commands this call's
 * action, to a command clause that resolves no action ("make it 8 bars long"), which no call grounded from its own
 * clause consumes.
 */
function isUnclaimed(claim: TimePhraseClaim, { actionName, commandedActions }: FigureScope): boolean {
    return claim.owner === null || (commandedActions.has(actionName) && claim.owner.actionType === null);
}

/**
 * The claims this call answers for: those of every clause commanding its action, or, when no clause resolves
 * to it, every claim, since any phrase of the request may then be its.
 */
function readOwnClaims(
    claims: readonly TimePhraseClaim[],
    commandedActions: ReadonlySet<string>,
    actionName: string
): TimePhraseClaim[] {
    if (!commandedActions.has(actionName)) {
        return [...claims];
    }
    return claims.filter((claim) => claim.owner?.actionType === actionName);
}

/** The refusal of the request's time phrases: one no command owns, or one this command's clauses cannot bind. */
function refuseTimePhrases(
    claims: readonly TimePhraseClaim[],
    commandedActions: ReadonlySet<string>,
    actionName: string,
    bindings: readonly TimePhraseBinding[]
): string | null {
    const unclaimed = claims.find((claim) => isUnclaimed(claim, { actionName, commandedActions }));
    if (unclaimed !== undefined) {
        return describeUnclaimed(unclaimed.phrase);
    }
    const own = readOwnClaims(claims, commandedActions, actionName);
    const clauses = [...new Set(own.map((claim) => claim.owner?.clause))];
    for (const clause of clauses) {
        const refusal = refuseClausePhrases(
            own.filter((claim) => claim.owner?.clause === clause).map((claim) => claim.phrase),
            bindings
        );
        if (refusal !== null) {
            return refusal;
        }
    }
    return null;
}

/**
 * Whether a figure is this call's to answer for: one in a clause commanding its action, or, when no clause
 * resolves to it, one in a clause that resolves no single action. A figure in another action's clause is that
 * action's.
 */
function isOwnFigure(claim: TimePhraseClaim, { actionName, commandedActions }: FigureScope): boolean {
    const owner = claim.owner?.actionType;
    return commandedActions.has(actionName) ? owner === actionName : owner === null;
}

function hasForm(figure: RequestTimePhrase, { form }: FigureBinding): boolean {
    return FIGURE_FORMS[form].test(figure.text.normalize('NFKC'));
}

function isDeclaredFigure(figure: RequestTimePhrase, declared: readonly FigureBinding[]): boolean {
    return declared.some((binding) => hasForm(figure, binding));
}

/**
 * The refusal of a second figure of one declared form in one command clause's figures: a command consumes the one
 * figure it declares ("3/4"), so another of that form ("and 5/4 afterwards") is no value of it.
 */
function refuseRepeatedFigures(own: readonly TimePhraseClaim[], declared: readonly FigureBinding[]): string | null {
    const clauses = [...new Set(own.map((claim) => claim.owner?.clause))];
    for (const binding of declared) {
        for (const clause of clauses) {
            const [first, second] = own.filter(
                (claim) => claim.owner?.clause === clause && hasForm(claim.phrase, binding)
            );
            if (first !== undefined && second !== undefined) {
                return `The request states "${first.phrase.text}" and "${second.phrase.text}" for ${binding.arguments.join(' and ')}, which state exactly one ${binding.form}`;
            }
        }
    }
    return null;
}

/**
 * The refusal of the figures no time phrase reads: one no command owns, one in this call's clauses that no
 * figure it declares consumes, or a second of a form it declares once. The guard fails closed, so a figure it
 * cannot place is never dropped.
 */
function refuseUnreadFigures(
    claims: readonly TimePhraseClaim[],
    scope: FigureScope,
    bindings: readonly TimePhraseBinding[],
    declared: readonly FigureBinding[]
): string | null {
    const unclaimed = claims.find((claim) => isUnclaimed(claim, scope));
    if (unclaimed !== undefined) {
        return describeUnclaimed(unclaimed.phrase);
    }
    const own = claims.filter((claim) => isOwnFigure(claim, scope));
    const unconsumed = own.find((claim) => !isDeclaredFigure(claim.phrase, declared));
    if (unconsumed !== undefined) {
        return describeUnhonoured(unconsumed.phrase, bindings);
    }
    return refuseRepeatedFigures(own, declared);
}

/**
 * The whole-request time-phrase guard, for an action that declares the time phrases it consumes; null for any
 * other action and for a request this call may run on. It reads every time phrase the request states, gives
 * each to the command clause it belongs to, and refuses when a phrase belongs to no command (or, while a clause
 * commands this action, to a command clause that resolves no action), when a phrase of this action's clauses is
 * one it cannot bind, or when two bind to one argument. It then fails closed on every figure or number word no
 * time phrase reads: one no command owns, one in this action's clauses that no figure the action declares
 * consumes, and a second of a declared form in one command clause's figures, is refused. A phrase or figure
 * another command's clause holds is that command's, so it never refuses this call.
 */
export function refuseUnconsumedTimePhrases({
    actionName,
    catalog,
    context,
    prompt,
}: TimePhraseGuardInput): string | null {
    const rules = getExecutableAppActionGroundingRules(actionName);
    const bindings = rules?.timePhrases;
    if (bindings === undefined) {
        return null;
    }
    const { masked, phrases, figures } = readRequestTimePhrases(prompt, context);
    if (phrases.length === 0 && figures.length === 0) {
        return null;
    }
    const { claims, commandedActions } = attributeTimePhrases(prompt, masked, [...phrases, ...figures], catalog);
    const phraseClaims = claims.filter((claim) => claim.phrase.kind !== 'unread-figure');
    const figureClaims = claims.filter((claim) => claim.phrase.kind === 'unread-figure');
    return (
        refuseTimePhrases(phraseClaims, commandedActions, actionName, bindings) ??
        refuseUnreadFigures(figureClaims, { actionName, commandedActions }, bindings, rules?.figures ?? [])
    );
}
