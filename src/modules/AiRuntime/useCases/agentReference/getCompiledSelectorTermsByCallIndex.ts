import { type ArbitraryCommandListEvidence } from '../compileArbitraryCommandList';

import { type CompiledSelectorTerms } from './admitCompiledTargets';

function buildCompiledSelectorTerms(
    item: ArbitraryCommandListEvidence['items'][number],
    selectors: ArbitraryCommandListEvidence['selectors']
): CompiledSelectorTerms | undefined {
    const selector = selectors.find((candidate) => candidate.itemId === item.itemId);
    if (selector === undefined) {
        return undefined;
    }
    const replay = selector.slice?.selector;
    return {
        targetArgument: item.targetArgument,
        where: selector.where ?? selector.predicate?.where ?? replay?.where,
        match: selector.predicate?.match ?? replay?.match,
    };
}

/**
 * The selector each compiled call's targets came from, keyed by call index across the whole batch:
 * a `match` selector's compiled fields, a set slice's replay fields, or a `where`-only selector's own.
 */
export function getCompiledSelectorTermsByCallIndex(
    evidence: ArbitraryCommandListEvidence | undefined,
    callIndexOffset: number
): ReadonlyMap<number, CompiledSelectorTerms> {
    const termsByCallIndex = new Map<number, CompiledSelectorTerms>();
    if (evidence === undefined) {
        return termsByCallIndex;
    }
    for (const item of evidence.items) {
        const terms = buildCompiledSelectorTerms(item, evidence.selectors);
        if (terms === undefined) {
            continue;
        }
        const ownIndexes = Array.from({ length: item.commandCount }, (_, offset) => item.commandStart + offset);
        for (const commandIndex of new Set([...ownIndexes, ...item.representativeCommandIndexes])) {
            termsByCallIndex.set(commandIndex + callIndexOffset, terms);
        }
    }
    return termsByCallIndex;
}
