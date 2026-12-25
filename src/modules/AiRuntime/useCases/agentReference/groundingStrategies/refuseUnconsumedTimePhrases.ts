import {
    getExecutableAppActionGroundingCatalog,
    getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { attributeTimePhrases, type TimePhraseClaim } from './attributeTimePhrases';
import { isTimePositionFigure } from './isTimePositionFigure';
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
    /** The action of every call in the batch, this one's included. */
    plannedActionNames: readonly string[];
    prompt: string;
};

/** The action a guard call answers for, the actions the request's clauses command, and those the batch calls. */
type ClaimScope = {
    actionName: string;
    commandedActions: ReadonlySet<string>;
    plannedActionNames: readonly string[];
    /** The request the claims' spans are placed in. */
    prompt: string;
};

/** How a request writes each form of figure an action can declare, in compatibility form: a meter as "3/4". */
const FIGURE_FORMS: Readonly<Record<FigureBinding['form'], RegExp>> = {
    meter: /^\d{1,2}\s*[/⁄]\s*\d{1,2}$/u,
};

/** The value kinds whose argument is a name or label the request writes, which a quoted string may be. */
const NAME_VALUE_KINDS: ReadonlySet<string> = new Set([
    'text-after-connector',
    'text-after-keyword-if-present',
    'string-literal',
    'marker-name',
    'section-name',
    'section-new-name',
]);

/** Whether an action takes a name or label argument, read from its descriptor's value rules. */
export function takesNameOrLabel(actionName: string): boolean {
    return (getExecutableAppActionGroundingRules(actionName)?.valueRules ?? []).some((rule) =>
        NAME_VALUE_KINDS.has(rule.kind)
    );
}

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

function describeUncalled(phrase: RequestTimePhrase): string {
    return `The request states ${describePhrase(phrase)}, for a command no call in this batch carries`;
}

function describeUnhonourable(phrase: RequestTimePhrase): string {
    return `The request states ${describePhrase(phrase)}, for a command that cannot honour a time`;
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
function isUnclaimed(claim: TimePhraseClaim, { actionName, commandedActions }: ClaimScope): boolean {
    return claim.owner === null || (commandedActions.has(actionName) && claim.owner.actionType === null);
}

/**
 * Whether a claim belongs to a command clause whose action no call in the batch carries ("and add one at bar 13"
 * beside a removal alone), so the time it states would vanish with that command.
 */
function isUncalled(claim: TimePhraseClaim, { plannedActionNames }: ClaimScope): boolean {
    const action = claim.owner?.actionType;
    return action !== undefined && action !== null && !plannedActionNames.includes(action);
}

/**
 * Whether a claim belongs to a command clause whose action the batch calls but whose grounding declares no time
 * phrases, so nothing reads the time it states. An action that declares them answers for its own phrases through
 * its own guard call, so a claim of its clauses is exempt here.
 */
function isForCommandWithoutTime(claim: TimePhraseClaim, { plannedActionNames }: ClaimScope): boolean {
    const action = claim.owner?.actionType;
    return (
        action !== undefined &&
        action !== null &&
        plannedActionNames.includes(action) &&
        getExecutableAppActionGroundingRules(action)?.timePhrases === undefined
    );
}

/**
 * The claims with each owner whose action no call carries re-read under the whole catalog, so a level clause that
 * names its track ("set the Drums to -6 dB") belongs to the level call the batch carries. The reading the guard is
 * handed withholds the referenced level phrases, which resolve such a clause to another action (or none) and would
 * refuse the meter call for a command "no call carries"; the level call's own grounding decides whether that
 * phrase stands, so the clause is answered for here by the call that carries its referenced action.
 */
function withReferencedLevelOwners(
    claims: readonly TimePhraseClaim[],
    referencedClaims: readonly TimePhraseClaim[],
    plannedActionNames: readonly string[]
): TimePhraseClaim[] {
    return claims.map((claim, index) => {
        const action = claim.owner?.actionType;
        const referencedAction = referencedClaims[index]?.owner?.actionType;
        const isUncalledAction = action !== undefined && action !== null && !plannedActionNames.includes(action);
        if (
            claim.owner === null ||
            !isUncalledAction ||
            referencedAction === undefined ||
            referencedAction === null ||
            !plannedActionNames.includes(referencedAction)
        ) {
            return claim;
        }
        return { ...claim, owner: { ...claim.owner, actionType: referencedAction } };
    });
}

/** The refusal of a claim no call answers for: one no command owns, or one whose command no call carries. */
function refuseUnanswered(claims: readonly TimePhraseClaim[], scope: ClaimScope): string | null {
    const unclaimed = claims.find((claim) => isUnclaimed(claim, scope));
    if (unclaimed !== undefined) {
        return describeUnclaimed(unclaimed.phrase);
    }
    const uncalled = claims.find((claim) => isUncalled(claim, scope));
    return uncalled === undefined ? null : describeUncalled(uncalled.phrase);
}

/**
 * The claims this call answers for: those of every clause commanding its action, or, when no clause resolves
 * to it, every claim, since any phrase of the request may then be its.
 */
function readOwnClaims(
    claims: readonly TimePhraseClaim[],
    { actionName, commandedActions }: ClaimScope
): TimePhraseClaim[] {
    if (!commandedActions.has(actionName)) {
        return [...claims];
    }
    return claims.filter((claim) => claim.owner?.actionType === actionName);
}

/**
 * The refusal of the request's time phrases: one no call answers for, or one this command's clauses cannot bind.
 */
function refuseTimePhrases(
    claims: readonly TimePhraseClaim[],
    scope: ClaimScope,
    bindings: readonly TimePhraseBinding[]
): string | null {
    const unanswered = refuseUnanswered(claims, scope);
    if (unanswered !== null) {
        return unanswered;
    }
    const unhonourable = claims.find((claim) => isForCommandWithoutTime(claim, scope));
    if (unhonourable !== undefined) {
        return describeUnhonourable(unhonourable.phrase);
    }
    const own = readOwnClaims(claims, scope);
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
function isOwnFigure(claim: TimePhraseClaim, { actionName, commandedActions }: ClaimScope): boolean {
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
 * The refusal of the figures no time phrase reads: one no call answers for, a bare figure in a time position in
 * the clause of a called command that declares no time phrases, one in this call's clauses that no figure it
 * declares consumes, or a second of a form it declares once. The guard fails closed, so a figure it cannot place
 * is never dropped; a figure of a non-time command that no time position holds ("set the Drums gain to -3 dB")
 * stays that command's.
 */
function refuseUnreadFigures(
    claims: readonly TimePhraseClaim[],
    scope: ClaimScope,
    bindings: readonly TimePhraseBinding[],
    declared: readonly FigureBinding[]
): string | null {
    const unanswered = refuseUnanswered(claims, scope);
    if (unanswered !== null) {
        return unanswered;
    }
    const unhonourable = claims.find(
        (claim) => isForCommandWithoutTime(claim, scope) && isTimePositionFigure(scope.prompt, claim.phrase)
    );
    if (unhonourable !== undefined) {
        return describeUnhonourable(unhonourable.phrase);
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
 * commands this action, to a command clause that resolves no action), when it belongs to a command whose action
 * no call in the batch carries or that a call carries without declaring any time phrase (the time would vanish
 * with that command), when a phrase of this action's clauses is one it cannot bind, or when two bind to
 * one argument. It then fails closed on every figure or number word no time phrase reads: one no command owns,
 * one whose command no call carries, one in this action's clauses that no figure the action declares consumes,
 * and a second of a declared form in one command clause's figures, is refused. A phrase the clause of another
 * command the batch calls holds is that command's, so it never refuses this call, unless that command declares no
 * time phrases: then its time phrases, and the bare figures in its clause that stand in a time position, are
 * refused here. A figure there with a value unit or object noun beside it, or after no time preposition, stays
 * that command's.
 */
export function refuseUnconsumedTimePhrases({
    actionName,
    catalog,
    context,
    plannedActionNames,
    prompt,
}: TimePhraseGuardInput): string | null {
    const rules = getExecutableAppActionGroundingRules(actionName);
    const bindings = rules?.timePhrases;
    if (bindings === undefined) {
        return null;
    }
    const { masked, phrases, figures } = readRequestTimePhrases(prompt, context, {
        quotedTimeAfterNameIntroducers: !plannedActionNames.some(takesNameOrLabel),
    });
    if (phrases.length === 0 && figures.length === 0) {
        return null;
    }
    const stated = [...phrases, ...figures];
    const read = attributeTimePhrases(prompt, masked, stated, catalog);
    const referenced = attributeTimePhrases(prompt, masked, stated, getExecutableAppActionGroundingCatalog());
    const claims = withReferencedLevelOwners(read.claims, referenced.claims, plannedActionNames);
    const { commandedActions } = read;
    const scope = { actionName, commandedActions, plannedActionNames, prompt };
    const phraseClaims = claims.filter((claim) => claim.phrase.kind !== 'unread-figure');
    const figureClaims = claims.filter((claim) => claim.phrase.kind === 'unread-figure');
    return (
        refuseTimePhrases(phraseClaims, scope, bindings) ??
        refuseUnreadFigures(figureClaims, scope, bindings, rules?.figures ?? [])
    );
}
