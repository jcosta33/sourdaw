import { readSplitSiblingAvailability, type SplitSiblingSelection } from './splitSiblingAvailability';

export function resolveRestoredTakeSelected(input: SplitSiblingSelection & { hasSelectedTake: boolean }): boolean {
    const siblings = readSplitSiblingAvailability(input);
    if (siblings.hasSelectedSibling) {
        return true;
    }
    // A live unselected sibling is the peer's current choice for this split
    // root, so a restored fragment keeps it; only when no live sibling remains
    // may the captured target's own selection be restored (at most one group).
    if (siblings.hasLiveEligibleSibling) {
        return false;
    }
    return input.target.selected && !input.hasSelectedTake;
}
