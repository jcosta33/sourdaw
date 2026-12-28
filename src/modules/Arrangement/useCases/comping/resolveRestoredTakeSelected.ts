import { type Take } from '../../models/TakeLane';

import { splitRootTakeId } from './splitRootTakeId';

export function resolveRestoredTakeSelected(input: {
    target: Take;
    reconciled: readonly Take[];
    live: readonly Take[];
    toById: ReadonlyMap<string, Take>;
    fromIds: ReadonlySet<string>;
    hasSelectedTake: boolean;
    isCandidateAvailable?: (candidate: Take) => boolean;
}): boolean {
    const rootId = splitRootTakeId(input.target.id);
    function isEligibleSibling(candidate: Take): boolean {
        const candidateAvailable = input.isCandidateAvailable === undefined || input.isCandidateAvailable(candidate);
        return (
            candidate.id !== input.target.id &&
            splitRootTakeId(candidate.id) === rootId &&
            (input.toById.has(candidate.id) || input.fromIds.has(candidate.id)) &&
            candidateAvailable
        );
    }
    function isSelectedEligibleSibling(candidate: Take): boolean {
        return candidate.selected && isEligibleSibling(candidate);
    }
    if (input.reconciled.some(isSelectedEligibleSibling) || input.live.some(isSelectedEligibleSibling)) {
        return true;
    }
    // A live unselected sibling is the peer's current choice for this split
    // root, so a restored fragment keeps it; only when no live sibling remains
    // may the captured target's own selection be restored (at most one group).
    if (input.live.some(isEligibleSibling)) {
        return false;
    }
    return input.target.selected && !input.hasSelectedTake;
}
