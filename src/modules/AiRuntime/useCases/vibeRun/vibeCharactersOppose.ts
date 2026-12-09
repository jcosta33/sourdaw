import { type OpposingVibeQuality } from './readOpposingVibeQualities';

/** Whether any pull has one of the two characters raise the metric band the other lowers. */
export function vibeCharactersOppose(opposing: readonly OpposingVibeQuality[], left: string, right: string): boolean {
    return opposing.some(
        (quality) =>
            (quality.raises === left && quality.lowers === right) ||
            (quality.raises === right && quality.lowers === left)
    );
}
