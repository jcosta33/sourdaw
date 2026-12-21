import { canonicalGroundingJson } from './canonicalGroundingJson';
import { type ActionPromptScope } from './promptScope';

/**
 * Whether the calls a coordinated scope grounds are exactly its targets, one call each, all making
 * the same change: a list states one figure, so a call that differs from its siblings, a call for a
 * track the list does not name, or a listed track left out refuses the whole list.
 */
function matchesCoordinatedTargets(input: {
    assignedArguments: readonly Readonly<Record<string, unknown>>[];
    targetArgument: string;
    targetIds: readonly string[];
}): boolean {
    const assertedIds = input.assignedArguments.map((arguments_) => arguments_[input.targetArgument]);
    const [first, ...siblings] = input.assignedArguments.map((arguments_) =>
        canonicalGroundingJson({ ...arguments_, [input.targetArgument]: null })
    );
    return (
        assertedIds.length === input.targetIds.length &&
        new Set(assertedIds).size === assertedIds.length &&
        assertedIds.every((id) => typeof id === 'string' && input.targetIds.includes(id)) &&
        siblings.every((change) => change === first)
    );
}

/**
 * Whether the calls owed to the selected scope's coordinated list name exactly its members; true when the scope
 * states no such list. The scope's calls are the whole set where one scope stands for the expansion, and
 * otherwise the slice after the calls the scopes before it took.
 */
export function answersCoordinatedTargets(input: {
    selectedScope: ActionPromptScope;
    scopes: readonly ActionPromptScope[];
    calls: readonly Readonly<Record<string, unknown>>[];
    targetRules: readonly { argument: string }[];
    appliesOneScopeToExpansion: boolean;
}): boolean {
    const coordinatedTargets = input.selectedScope.coordinatedTargets;
    if (!coordinatedTargets) {
        return true;
    }
    const scopeIndex = input.scopes.indexOf(input.selectedScope);
    const firstOrdinal = input.scopes
        .slice(0, scopeIndex)
        .reduce((count, scope) => count + (scope.referenceSlots ?? 1), 0);
    let assignedArguments = input.calls;
    if (!input.appliesOneScopeToExpansion) {
        assignedArguments = input.calls.slice(firstOrdinal, firstOrdinal + coordinatedTargets.memberIds.length);
    }
    const targetArgument = input.targetRules[0]?.argument;
    if (scopeIndex < 0 || targetArgument === undefined) {
        return false;
    }
    return matchesCoordinatedTargets({
        assignedArguments,
        targetArgument,
        targetIds: coordinatedTargets.memberIds,
    });
}
