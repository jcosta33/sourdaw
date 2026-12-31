/** Answers `previous` itself when `next` holds the same beats, so an untouched selection stays recognisable. */
export function keepUnchangedSelection(previous: number[], next: number[]): number[] {
    if (next.length !== previous.length) {
        return next;
    }

    // Both ways round, because a beat listed twice can hide one that is missing.
    const held = new Set(previous);
    const wanted = new Set(next);
    if (next.every((beat) => held.has(beat)) && previous.every((beat) => wanted.has(beat))) {
        return previous;
    }
    return next;
}
