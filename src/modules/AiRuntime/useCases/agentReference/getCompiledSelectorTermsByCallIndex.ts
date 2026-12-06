import { type ArbitraryCommandListEvidence } from '../compileArbitraryCommandList';

import { type CompiledSelectorTerms } from './admitCompiledTargets';

/**
 * The selector each compiled call's targets came from, keyed by call index across the whole batch:
 * a `match` selector's compiled fields, a set slice's replay fields, or a `where`-only selector's own.
 */
export function getCompiledSelectorTermsByCallIndex(
    evidence: ArbitraryCommandListEvidence | undefined,
    callIndexOffset: number
): ReadonlyMap<number, CompiledSelectorTerms> {
    const termsByCallIndex = new Map<number, CompiledSelectorTerms>();
    for (const item of evidence?.items ?? []) {
        const selector = evidence?.selectors.find((candidate) => candidate.itemId === item.itemId);
        if (selector === undefined) {
            continue;
        }
        const replay = selector.slice?.selector;
        const terms: CompiledSelectorTerms = {
            targetArgument: item.targetArgument,
            where: selector.where ?? selector.predicate?.where ?? replay?.where,
            match: selector.predicate?.match ?? replay?.match,
        };
        const ownIndexes = Array.from({ length: item.commandCount }, (_, offset) => item.commandStart + offset);
        for (const commandIndex of new Set([...ownIndexes, ...item.representativeCommandIndexes])) {
            termsByCallIndex.set(commandIndex + callIndexOffset, terms);
        }
    }
    return termsByCallIndex;
}
