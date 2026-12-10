import {
    type getExecutableAppActionGroundingCatalog,
    type getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ActionPromptScope } from './promptScope';
import { readActionClause } from './readActionClause';
import { type ChordVocabulary } from './readNamedChordParts';

type GroundingValueRule = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['valueRules'][number];

const CLAUSE_READ_UNITS: ReadonlySet<string> = new Set(['beat-length', 'bar-count', 'velocity']);

/** Whether a value rule reads its value from what the action's own clause states. */
function readsActionClause(valueRule: GroundingValueRule): boolean {
    if (valueRule.kind === 'pitch-class' || valueRule.kind === 'chord-quality') {
        return true;
    }
    return valueRule.kind === 'number-if-present' && CLAUSE_READ_UNITS.has(valueRule.unit ?? '');
}

function getChordVocabulary(valueRules: readonly GroundingValueRule[]): ChordVocabulary | null {
    const roots = valueRules.find((rule) => rule.kind === 'pitch-class');
    const qualities = valueRules.find((rule) => rule.kind === 'chord-quality');
    if (roots?.kind !== 'pitch-class' || qualities?.kind !== 'chord-quality') {
        return null;
    }
    return { names: roots.names, phrases: qualities.phrases };
}

/** The scope with what its action's own clause states, for an action whose values are read from it. */
export function withActionClause<Scope extends ActionPromptScope>(
    scope: Scope,
    prompt: string,
    valueRules: readonly GroundingValueRule[],
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>
): Scope {
    if (!valueRules.some(readsActionClause)) {
        return scope;
    }
    const chordVocabulary = getChordVocabulary(valueRules);
    return { ...scope, actionClause: readActionClause({ prompt, actionScope: scope, catalog, chordVocabulary }) };
}
