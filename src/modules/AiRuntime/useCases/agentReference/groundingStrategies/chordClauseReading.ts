/** What a chord's length reads as: stated in beats, stated in a way no unit here resolves, or not stated. */
export type ChordLengthReading = { stated: false } | { stated: true; beats: number | null };

/**
 * What one chord clause of a request states. A part the clause states more than once with different
 * values, or in a form the reader cannot resolve, never reads as a value.
 */
export type ChordClauseReading = {
    /**
     * Whether the request is read whole for this call: it holds exactly as many chord clauses as the
     * batch holds chord calls, this clause is not negated or declined, and every word of it is read.
     * Otherwise no value of the call holds.
     */
    readsWhole: boolean;
    /** Why the request is refused for this call, in words the user can read; null leaves the generic reason. */
    refusal: string | null;
    beat: number | null;
    roots: readonly number[];
    qualities: readonly string[];
    /** A bass or slash phrase names a second pitch the call cannot carry. */
    namesBassNote: boolean;
    length: ChordLengthReading;
};
