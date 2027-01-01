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

function isSplitSibling(input: SplitSiblingSelection, candidate: Take): boolean {
    return (
        candidate.id !== input.target.id &&
        splitRootTakeId(candidate.id) === splitRootTakeId(input.target.id) &&
        (input.toById.has(candidate.id) || input.fromIds.has(candidate.id))
    );
}

function isAvailableSplitSibling(input: SplitSiblingSelection, candidate: Take): boolean {
    return (
        isSplitSibling(input, candidate) &&
        (input.isCandidateAvailable === undefined || input.isCandidateAvailable(candidate))
    );
}

export function readSplitSiblingAvailability(input: SplitSiblingSelection): SplitSiblingAvailability {
    // A take still live in the lane is the peer's current choice for the split
    // root even when the paired clip leg already removed its clip;
    // reconciled/captured candidates still obey the clip-liveness rule.
    const hasSelectedSibling =
        input.reconciled.some((candidate) => candidate.selected && isAvailableSplitSibling(input, candidate)) ||
        input.live.some((candidate) => candidate.selected && isSplitSibling(input, candidate));
    const hasLiveEligibleSibling = input.live.some((candidate) => isSplitSibling(input, candidate));
    return { hasSelectedSibling, hasLiveEligibleSibling };
}
