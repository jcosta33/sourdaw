/** Answers `previous` itself when `next` holds the same beats, so an untouched selection stays recognisable. */
export function keepUnchangedSelection(previous: number[], next: number[]): number[] {
    const held = new Set(previous);
    if (next.length === previous.length && next.every((beat) => held.has(beat))) {
        return previous;
    }
    return next;
}
