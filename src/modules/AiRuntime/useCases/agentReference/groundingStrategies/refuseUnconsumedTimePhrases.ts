import {
    getExecutableAppActionGroundingRules,
    type getExecutableAppActionGroundingCatalog,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { attributeTimePhrases, type TimePhraseClaim } from './attributeTimePhrases';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { TIME_PHRASE_LABELS, type RequestTimePhrase, type TimePhraseBinding } from './requestTimePhrase';

type TimePhraseGuardInput = {
    actionName: string;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
    prompt: string;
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

/**
 * The whole-request time-phrase guard, for an action that declares the time phrases it consumes; null for any
 * other action and for a request this call may run on. It reads every time phrase the request states, gives
 * each to the command clause it belongs to, and refuses when a phrase belongs to no command, when a phrase of
 * this action's clauses is one it cannot bind, or when two bind to one argument. A phrase another command's
 * clause holds is that command's, so it never refuses this call.
 */
export function refuseUnconsumedTimePhrases({
    actionName,
    catalog,
    context,
    prompt,
}: TimePhraseGuardInput): string | null {
    const bindings = getExecutableAppActionGroundingRules(actionName)?.timePhrases;
    if (bindings === undefined) {
        return null;
    }
    const { masked, phrases } = readRequestTimePhrases(prompt, context);
    if (phrases.length === 0) {
        return null;
    }
    const { claims, commandedActions } = attributeTimePhrases(prompt, masked, phrases, catalog);
    const unclaimed = claims.find((claim) => claim.owner === null);
    if (unclaimed !== undefined) {
        return `The request states ${describePhrase(unclaimed.phrase)}, which no command in it consumes`;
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
