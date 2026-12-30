/** One change reads as itself. Several read as a count, as do changes the history holds no entry for. */
export function summarizeCommittedChanges(texts: readonly string[], commandCount: number): string {
    const [first, ...rest] = texts;
    if (first !== undefined && rest.length === 0) {
        return first;
    }
    const count = first === undefined ? commandCount : texts.length;
    if (count === 1) {
        return '1 change';
    }
    return `${count} changes`;
}
