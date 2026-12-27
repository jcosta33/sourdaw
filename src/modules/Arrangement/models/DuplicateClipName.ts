const TRAILING_COPY_MARKERS = /(?: \(copy(?: \d+)?\))+$/;

/**
 * The name for the next duplicate of a clip. Trailing copy markers on the
 * source are stripped to derive a stable base, so repeated duplicates number
 * the same base instead of stacking markers. An empty base stays empty: its
 * copies are ` (copy)`, ` (copy 2)`, … Held names are never rewritten: they
 * only decide which candidate is free. The comparison is exact and
 * case-sensitive, and a user-named trailing "(copy)" takes the same slot.
 */
export function nextDuplicateClipName(sourceName: string, existingClipNames: Iterable<string>): string {
    const base = sourceName.replace(TRAILING_COPY_MARKERS, '');
    const existingNames = new Set(existingClipNames);

    const firstCandidate = `${base} (copy)`;
    if (!existingNames.has(firstCandidate)) {
        return firstCandidate;
    }

    let number = 2;
    while (existingNames.has(`${base} (copy ${number})`)) {
        number += 1;
    }
    return `${base} (copy ${number})`;
}
