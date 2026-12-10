export type SectionNameSlot = {
    /** Whether the slot also holds the new name of a rename, as "Chorus to Hook". */
    holdsNewName: boolean;
    /** Whether the name runs to the end of the clause, as a range-first name or a label after the range does. */
    readsToClauseEnd: boolean;
    text: string;
};
