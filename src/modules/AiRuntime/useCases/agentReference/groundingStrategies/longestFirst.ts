/** Longest first, so an alternation prefers "major 7" over "major". */
export function longestFirst(values: readonly string[]): string[] {
    return [...values].toSorted((left, right) => right.length - left.length);
}
