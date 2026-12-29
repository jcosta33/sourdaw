import { type Take } from '../../models/TakeLane';

import { splitRootTakeId } from './splitRootTakeId';

export type SplitSiblingSelection = {
    target: Take;
    reconciled: readonly Take[];
    live: readonly Take[];
    toById: ReadonlyMap<string, Take>;
    fromIds: ReadonlySet<string>;
    isCandidateAvailable?: (candidate: Take) => boolean;
};

export type SplitSiblingAvailability = {
    hasSelectedSibling: boolean;
    hasLiveEligibleSibling: boolean;
};

function isEligibleSplitSibling(input: SplitSiblingSelection, candidate: Take): boolean {
    return (
        candidate.id !== input.target.id &&
        splitRootTakeId(candidate.id) === splitRootTakeId(input.target.id) &&
        (input.toById.has(candidate.id) || input.fromIds.has(candidate.id)) &&
        (input.isCandidateAvailable === undefined || input.isCandidateAvailable(candidate))
    );
}

export function readSplitSiblingAvailability(input: SplitSiblingSelection): SplitSiblingAvailability {
    const hasSelectedSibling =
        input.reconciled.some((candidate) => candidate.selected && isEligibleSplitSibling(input, candidate)) ||
        input.live.some((candidate) => candidate.selected && isEligibleSplitSibling(input, candidate));
    const hasLiveEligibleSibling = input.live.some((candidate) => isEligibleSplitSibling(input, candidate));
    return { hasSelectedSibling, hasLiveEligibleSibling };
}
