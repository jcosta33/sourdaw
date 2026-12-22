import { type ProjectContext } from '../../models/ProjectContext';

import { exceptedRestClauses } from './addExceptedRestProtection';
import { blankRanges } from './blankRanges';
import { namesRole } from './namesRole';
import { protectionMemberRanges } from './readProtectionMemberEnd';
import { protectionSlots, type Range, type Slot } from './readProtectionSlots';
import { readRequestTargetTrackIds } from './readRequestTargetTrackIds';
import { RESERVED_SELECTION } from './readSelectionPhrases';

/**
 * How collective members are read, or null where they read as ordinary words. `restTrackIds` is every track
 * the rest of the mix stands for, all but the ones the request edits, and `restBusIds` the buses among them;
 * both are null where the rest of the mix alone is inert (a refinement's text).
 */
export type CollectiveReading = {
    restTrackIds: readonly string[] | null;
    restBusIds: readonly string[] | null;
} | null;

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

/** A protection with its opening and closing words, where a selection phrase ("as it is") points at nothing. */
function readWholeProtectionRanges(masked: string, slot: Slot): Range[] {
    if (slot.lead !== null) {
        return [slot.clause];
    }
    const closer = slot.closerRange === null ? [] : [slot.closerRange];
    return [...readStatedRanges(masked, slot), ...closer];
}

/**
 * Whether the request, outside its protections, also points at something it does not name: the selection,
 * a role or a VCA group. Which tracks that changes is not read here, so none can be called untouched.
 */
function pointsAtUnnamedTarget(
    masked: string,
    slots: readonly Slot[],
    references: Parameters<typeof readRequestTargetTrackIds>[0],
    context: ProjectContext
): boolean {
    const protections = [
        ...slots.flatMap((slot) => readWholeProtectionRanges(masked, slot)),
        ...exceptedRestClauses.read(masked),
    ];
    const instruction = blankRanges(masked, protections, ' ');
    const groupIds = new Set((context.vcaGroups ?? []).map((group) => group.id));
    const namesGroup = references.some(
        (reference) =>
            !protections.some(({ start, end }) => reference.start >= start && reference.end <= end) &&
            Array.from(reference.denotes).some((id) => groupIds.has(id))
    );
    return namesGroup || instruction.search(RESERVED_SELECTION) !== -1 || namesRole(instruction);
}

/**
 * The one gate for every collective reading. A request reads as it would without its collective members
 * when it names no track to change outside its protection clauses, since nothing says what "else" or "them"
 * leaves out, and when it also points at a target it does not name.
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
    const { edited } = readRequestTargetTrackIds(references, clauses, context, scanned);
    if (edited.size === 0 || pointsAtUnnamedTarget(masked, slots, references, context)) {
        return null;
    }
    if (input.readsRestOfMix === false) {
        return { restTrackIds: null, restBusIds: null };
    }
    const rest = context.tracks.filter((track) => !edited.has(track.id));
    return {
        restTrackIds: rest.map((track) => track.id),
        restBusIds: rest.filter((track) => track.kind === 'bus').map((track) => track.id),
    };
}
