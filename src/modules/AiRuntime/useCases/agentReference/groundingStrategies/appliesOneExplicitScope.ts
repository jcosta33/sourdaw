import { countLevelFigures } from './countLevelFigures';
import { type ActionPromptScope } from './promptScope';
import { statesPercentLevel } from './statesPercentLevel';

/**
 * Whether the one scope the request reads applies to every call a compiled expansion makes: the expansion
 * is one target set the scope names, so the scope's own slots are not counted against the calls. A
 * fader-level scope stating a percent figure is held to its slots instead when it took in a continuation, a
 * list of separate levels each with its own slot, or states more than one level figure: a joiner that splits
 * no clause ("-", "/", "plus", "&", brackets) leaves two levels in one scope, and one figure must not satisfy
 * a track that the other belongs to. Every other scope keeps the one-scope reading.
 */
export function appliesOneExplicitScope(
    compilerExpandedTargets: boolean,
    scopes: readonly ActionPromptScope[],
    actionName: string
): boolean {
    const [scope] = scopes;
    if (!compilerExpandedTargets || scopes.length !== 1 || scope === undefined) {
        return false;
    }
    if (!statesPercentLevel(scope, actionName)) {
        return true;
    }
    return scope.continuationStarts === undefined && countLevelFigures(scope.masked) <= 1;
}
