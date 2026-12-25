import { type ChordClauseReading } from './chordClauseReading';
import { type StatedQuantity } from './readStatedQuantities';

export type PromptClause = {
    masked: string;
    text: string;
};

/** The texts a source and a destination reference are read from. */
export type PromptRoleTexts = {
    destination: string;
    source: string;
};

/** What one action's own clause states: every quantity with its unit. Spans refer to `text`. */
export type ActionClause = {
    text: string;
    quantities: readonly StatedQuantity[];
};

export type ActionPromptScope = PromptClause & {
    /** Set for a command whose values are read from its own clause: what that clause states (see `readActionClause`). */
    actionClause?: ActionClause;
    directional: boolean;
    matchedIntentPhrase: string;
    /** Set when a referenced level phrase named the scope's action: the text of the reference in its slot. */
    referencedSlot?: string;
    /** The track kind noun written right before that reference ("set channel Drums to"), lowercased. */
    referencedKindNoun?: string;
    /**
     * Set when the roles are not the halves of `text` around its first `to`: a scope that took in a
     * continuation clause, or one attached to the clause naming its destination.
     */
    roleTexts?: PromptRoleTexts;
    /** How many same-action calls this scope grounds; one when absent. */
    referenceSlots?: number;
    /** Where each continuation clause the scope took in starts, relative to its text. */
    continuationStarts?: readonly number[];
    /**
     * Set when the scope states one change for a coordinated list of tracks: every track the list
     * names. The scope's calls must target exactly `memberIds`, one call each.
     */
    coordinatedTargets?: {
        memberIds: readonly string[];
        /** Whole resolved member spans relative to this scope's original text. */
        references: readonly { id: string; start: number; end: number }[];
    };
    /**
     * Set when `coordinatedTargets` came from a source-set reading of sends to one bus ("every vocal
     * send to the Hall"): its members were resolved as a set, so each call's track is grounded by
     * membership rather than by a reference of its own.
     */
    sendSet?: true;
    /** Set on a chord add's scope: what the chord's own clause of the request states, for the chord value rules. */
    chordReading?: ChordClauseReading;
    /** Set when a figure-less level clause is followed by a comma-cut bare or relative percent amount. */
    trailingRelativePercent?: string;
};
