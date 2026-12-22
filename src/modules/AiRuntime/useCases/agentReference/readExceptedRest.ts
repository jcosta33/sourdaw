import { type ProjectContext } from '../../models/ProjectContext';

import { addExceptedRestProtection, exceptedRestClauses } from './addExceptedRestProtection';
import { protectionAccumulator, type Accumulator } from './protectionAccumulator';
import { type CollectiveReading } from './readCollectiveReading';
import { type Range, type Slot } from './readProtectionSlots';
import { type NamedRange } from './readSlotReferences';
import { type BoundMember } from './SlotReading';

const { createAccumulator, exemptRestMembers } = protectionAccumulator;

/** What the excepted clauses read as the rest of the mix protect, and how the slots around them are read. */
type ExceptedRestReading = {
    protections: Accumulator[];
    ranges: Range[];
    /** Whether a slot is a piece of one of those clauses, which is not read on its own. */
    holdsPiece: (slot: Slot) => boolean;
    /** Leaves what a carve-out after a clause names out of that clause's rest of the mix. */
    carveOut: (from: number, members: readonly BoundMember[]) => void;
};

/** The excepted clauses to read as the rest of the mix: none where the rest of the mix reads nothing. */
export function readExceptedRest(
    masked: string,
    references: readonly NamedRange[],
    context: ProjectContext,
    collective: CollectiveReading
): ExceptedRestReading {
    const restTrackIds = collective?.restTrackIds ?? null;
    const trackIds = new Set(context.tracks.map((track) => track.id));
    const clauses = restTrackIds === null ? [] : exceptedRestClauses.readResolved(masked, references, trackIds);
    const kept = clauses.map((clause) => {
        const found = createAccumulator();
        addExceptedRestProtection(found, clause, restTrackIds ?? []);
        return { clause, found };
    });
    return {
        protections: kept.map(({ found }) => found),
        ranges: clauses.map(({ start, end }) => ({ start, end })),
        holdsPiece: (slot) => clauses.some((clause) => exceptedRestClauses.isClosedPieceOf(slot, clause)),
        carveOut: (from, members) => {
            for (const { found } of kept.filter(({ clause }) => clause.end <= from)) {
                exemptRestMembers(found, members);
            }
        },
    };
}
