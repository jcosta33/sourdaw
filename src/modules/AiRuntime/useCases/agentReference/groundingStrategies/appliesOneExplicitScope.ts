import { countLevelFigures } from './countLevelFigures';
import { type ActionPromptScope } from './promptScope';

/**
 * Whether the one scope the request reads applies to every call a compiled expansion makes: the expansion
 * is one target set the scope names, so the scope's own slots are not counted against the calls. A scope
 * that took in a continuation is a list of separate levels, each with its own slot, so it is held to its
 * slot count like any list and a compiled list that omits a member refuses. So is a scope stating more than
 * one level figure: a joiner that splits no clause ("-", "/", "plus", "&", brackets) leaves two levels in
 * one scope, and one figure must not satisfy a track that the other belongs to.
 */
export function appliesOneExplicitScope(
    compilerExpandedTargets: boolean,
    scopes: readonly ActionPromptScope[]
): boolean {
    const [scope] = scopes;
    return (
        compilerExpandedTargets &&
        scopes.length === 1 &&
        scope?.continuationStarts === undefined &&
        countLevelFigures(scope?.masked ?? '') <= 1
    );
}
