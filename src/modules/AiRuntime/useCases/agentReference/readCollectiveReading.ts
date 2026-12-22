import { type ProjectContext } from '../../models/ProjectContext';

import { exceptedRestClauses } from './addExceptedRestProtection';
import { protectionMemberRanges } from './readProtectionMemberEnd';
import { protectionSlots, type Range, type Slot } from './readProtectionSlots';
import { readRequestTargetTrackIds } from './readRequestTargetTrackIds';

/**
 * How collective members are read, or null where they read as ordinary words. `restTrackIds` is every track
 * the rest of the mix stands for, or null where it alone is inert (a refinement's text).
 */
export type CollectiveReading = { restTrackIds: readonly string[] | null } | null;

/** A member is read with the word before it, which is its verb when the slot starts after one. */
function asksChange(masked: string, { start, end }: Range): boolean {
    const wordBefore = masked.slice(0, start).search(/\S+\s*$/u);
    return (
        protectionSlots.statesAction(masked.slice(start, end)) ||
        (wordBefore >= 0 && protectionSlots.statesAction(masked.slice(wordBefore, end)))
    );
}

/**
 * What a slot states as a protection: all of one with opening words, and in one with none ("turn the Vocals
 * down and the rest stays unchanged") only the members that ask for no change.
 */
function readStatedRanges(masked: string, slot: Slot): Range[] {
    if (slot.lead !== null) {
        return [slot];
    }
    return protectionMemberRanges.read(masked, slot).filter((member) => !asksChange(masked, member));
}

/** The text that states protections, with the excepted clauses the slots cut apart. */
function readProtectionClauseRanges(masked: string, slots: readonly Slot[]): Range[] {
    return [...slots.flatMap((slot) => readStatedRanges(masked, slot)), ...exceptedRestClauses.read(masked)];
}

/**
 * The one gate for every collective reading: a request that names no track to change outside its protection
 * clauses reads as it would without them, since nothing says what "else" or "them" leaves out.
 */
export function readCollectiveReading(input: {
    references: Parameters<typeof readRequestTargetTrackIds>[0];
    masked: string;
    slots: readonly Slot[];
    context: ProjectContext;
    scanned: string;
    readsRestOfMix: boolean | undefined;
}): CollectiveReading {
    const { references, masked, slots, context, scanned } = input;
    const clauses = readProtectionClauseRanges(masked, slots);
    if (readRequestTargetTrackIds(references, clauses, context, scanned).edited.size === 0) {
        return null;
    }
    if (input.readsRestOfMix === false) {
        return { restTrackIds: null };
    }
    return { restTrackIds: context.tracks.map((track) => track.id) };
}
