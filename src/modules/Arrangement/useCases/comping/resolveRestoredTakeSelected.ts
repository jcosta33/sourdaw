import { type Take } from '../../models/TakeLane';

import { splitRootTakeId } from './splitRootTakeId';

type SplitSiblingSelection = {
    target: Take;
    reconciled: readonly Take[];
    live: readonly Take[];
    toById: ReadonlyMap<string, Take>;
    fromIds: ReadonlySet<string>;
    isCandidateAvailable?: (candidate: Take) => boolean;
};

function isEligibleSplitSibling(input: SplitSiblingSelection, candidate: Take): boolean {
    return (
        candidate.id !== input.target.id &&
        splitRootTakeId(candidate.id) === splitRootTakeId(input.target.id) &&
        (input.toById.has(candidate.id) || input.fromIds.has(candidate.id)) &&
        (input.isCandidateAvailable === undefined || input.isCandidateAvailable(candidate))
    );
}

function hasSelectedEligibleSplitSibling(input: SplitSiblingSelection): boolean {
    return (
        input.reconciled.some((candidate) => candidate.selected && isEligibleSplitSibling(input, candidate)) ||
        input.live.some((candidate) => candidate.selected && isEligibleSplitSibling(input, candidate))
    );
}

export function resolveModifiedTakeSelected(input: SplitSiblingSelection & { liveSelected: boolean }): boolean {
    if (input.liveSelected) {
        return true;
    }
    return hasSelectedEligibleSplitSibling(input);
}

export function resolveRestoredTakeSelected(input: SplitSiblingSelection & { hasSelectedTake: boolean }): boolean {
    if (hasSelectedEligibleSplitSibling(input)) {
        return true;
    }
    // A live unselected sibling is the peer's current choice for this split
    // root, so a restored fragment keeps it; only when no live sibling remains
    // may the captured target's own selection be restored (at most one group).
    if (input.live.some((candidate) => isEligibleSplitSibling(input, candidate))) {
        return false;
    }
    return input.target.selected && !input.hasSelectedTake;
}
