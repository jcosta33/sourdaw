/** Whether two Automerge head sets contain the exact same head hashes. */
export function haveSameHeads(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sortedLeft = left.map(String).toSorted();
    const sortedRight = right.map(String).toSorted();
    return sortedLeft.every((head, index) => head === sortedRight[index]);
}
