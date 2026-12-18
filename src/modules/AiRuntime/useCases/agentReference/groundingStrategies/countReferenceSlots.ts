import { countLevelFigures } from './countLevelFigures';
import { LEVEL_ACTION_NAME, PERCENT_FIGURE } from './latchWithdrawalBeforeUnreadClause';
import { type ActionPromptScope } from './promptScope';

/**
 * Whether the scope's levels are held to its slots: every scope of a compiled expansion, and on any route a
 * fader-level scope that states a percent figure. A pure decibel scope on a direct route is read as before.
 */
function holdsLevelsToSlots(scope: ActionPromptScope, compilerExpandedTargets: boolean, actionName: string): boolean {
    return compilerExpandedTargets || (actionName === LEVEL_ACTION_NAME && PERCENT_FIGURE.test(scope.masked));
}

/**
 * How many references the scopes ask a call each: a scope's own slots. A scope held to its slots that states
 * more level figures than it has slots is no count at all: a joiner that splits no clause ("plus", "&",
 * brackets) leaves levels in one scope that no slot owns, so no number of calls answers it and the count
 * never equals one.
 */
export function countReferenceSlots(
    scopes: readonly ActionPromptScope[],
    compilerExpandedTargets: boolean,
    actionName: string
): number {
    return scopes.reduce((count, scope) => {
        const slots = scope.referenceSlots ?? 1;
        const unowned =
            holdsLevelsToSlots(scope, compilerExpandedTargets, actionName) && countLevelFigures(scope.masked) > slots;
        return unowned ? Number.POSITIVE_INFINITY : count + slots;
    }, 0);
}
