import { readSplitSiblingAvailability, type SplitSiblingSelection } from './splitSiblingAvailability';

export function resolveModifiedTakeSelected(input: SplitSiblingSelection & { liveSelected: boolean }): boolean {
    if (input.liveSelected) {
        return true;
    }
    return readSplitSiblingAvailability(input).hasSelectedSibling;
}
