/** A change in words: the track to name before it, when one needs naming, and what happened. */
export type ChangeText = {
    name: string | null;
    /** Words that lead into the detail and may be cut short, such as the bus a send level goes to. */
    lead?: string;
    detail: string;
    /** Whether the detail is the value the change left, rather than a description of the change. */
    statesValue: boolean;
    /** The change left a value, but the song no longer holds the track or bus that would name it. */
    unnamed?: boolean;
};

/** One change reads as itself. Several read as a count, as do changes the history holds no entry for. */
export function summarizeCommittedChanges(changes: readonly ChangeText[], commandCount: number): ChangeText {
    const [first, ...rest] = changes;
    if (first !== undefined && rest.length === 0) {
        return first;
    }
    const count = first === undefined ? commandCount : changes.length;
    const detail = count === 1 ? '1 change' : `${count} changes`;
    return { name: null, detail, statesValue: false };
}
