import { type OpposingVibeQuality } from './readOpposingVibeQualities';

/** The most readings a card offers, as `brief.compile` allows a provider to offer. */
export const OPPOSING_READINGS_MAX = 3;

function opposes(opposing: readonly OpposingVibeQuality[], left: string, right: string): boolean {
    return opposing.some(
        (quality) =>
            (quality.raises === left && quality.lowers === right) ||
            (quality.raises === right && quality.lowers === left)
    );
}

/** Places the characters one by one in request order, each in the first reading none of whose members it opposes. */
function assignReadings(clashes: readonly (readonly boolean[])[], readingCount: number): number[] | null {
    const assigned: number[] = [];
    function place(index: number): boolean {
        if (index === clashes.length) {
            return true;
        }
        const usedSoFar = Math.max(-1, ...assigned);
        for (let reading = 0; reading <= Math.min(usedSoFar + 1, readingCount - 1); reading++) {
            const blocked = assigned.some((other, otherIndex) => other === reading && clashes[index]?.[otherIndex]);
            if (blocked) {
                continue;
            }
            assigned[index] = reading;
            if (place(index + 1)) {
                return true;
            }
            assigned.length = index;
        }
        return false;
    }
    return place(0) ? assigned : null;
}

/**
 * The requested characters split into the fewest readings in which no two characters oppose, each
 * reading in request order. A character that opposes none stands in every reading, since no reading
 * can hold it against another. Null when nothing opposes, or when more than
 * `OPPOSING_READINGS_MAX` readings would be needed.
 */
export function partitionOpposingVibeQualities(
    descriptors: readonly string[],
    opposing: readonly OpposingVibeQuality[]
): string[][] | null {
    const contested = descriptors.filter((descriptor) =>
        descriptors.some((other) => opposes(opposing, descriptor, other))
    );
    if (contested.length === 0) {
        return null;
    }
    const clashes = contested.map((left) => contested.map((right) => opposes(opposing, left, right)));
    for (let readingCount = 2; readingCount <= OPPOSING_READINGS_MAX; readingCount++) {
        const assigned = assignReadings(clashes, readingCount);
        if (assigned === null) {
            continue;
        }
        return Array.from({ length: readingCount }, (_, reading) =>
            descriptors.filter(
                (descriptor) => !contested.includes(descriptor) || assigned[contested.indexOf(descriptor)] === reading
            )
        ).filter((characters) => characters.length > 0);
    }
    return null;
}
