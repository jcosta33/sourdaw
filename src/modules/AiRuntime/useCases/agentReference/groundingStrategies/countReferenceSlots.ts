import { countLevelFigures } from './countLevelFigures';
import { type ActionPromptScope } from './promptScope';
import { statesPercentLevel } from './statesPercentLevel';

/**
 * How many references the scopes ask a call each: a scope's own slots. A fader-level scope stating a percent
 * figure that states more level figures than it has slots is no count at all: a joiner that splits no clause
 * ("plus", "&", brackets) leaves levels in one scope that no slot owns, so no number of calls answers it and
 * the count never equals one. Decibel scopes and other actions are counted by their slots alone.
 */
export function countReferenceSlots(scopes: readonly ActionPromptScope[], actionName: string): number {
    return scopes.reduce((count, scope) => {
        const slots = scope.referenceSlots ?? 1;
        const unowned = statesPercentLevel(scope, actionName) && countLevelFigures(scope.masked) > slots;
        return unowned ? Number.POSITIVE_INFINITY : count + slots;
    }, 0);
}
