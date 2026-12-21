import { protectionAccumulator, type Accumulator } from './protectionAccumulator';
import { type Range, type Slot } from './readProtectionSlots';
import { type NamedRange, slotReferences } from './readSlotReferences';
import { type SlotReading } from './SlotReading';

/**
 * A negated state verb ("don't mute Keys or Drums") keeps that state of each owner a member names bare, never the whole
 * owner; a member stating its own state or control ("or solo Drums") keeps only its own.
 */
function keepOnlyStateVerb(reading: SlotReading, stateVerb: string | null): void {
    if (stateVerb === null) {
        return;
    }
    for (const owner of [...reading.bound, ...reading.selection]) {
        if (owner.controls.length === 0) {
            owner.controls.push(stateVerb);
        }
    }
}

/** The controls a slot keeps of a member it does not list controls for: its negated state verb, or none (the whole). */
function readStateControls(slot: Slot): string[] {
    return slot.stateVerb === null ? [] : [slot.stateVerb];
}

/** The clause of a negated state verb whose every member binds an owner, leaving none unread or handed off. */
function readResolvedStateClause(slot: Slot, reading: SlotReading): Range[] {
    const owners = reading.bound.length + reading.selection.length;
    const resolves = reading.everyOwnerBinds && reading.unreadContinuations.length === 0 && owners > 0;
    return slot.stateVerb !== null && resolves ? [slot.clause] : [];
}

/**
 * "Leave the Drums alone otherwise" keeps everything but the request's own targets, and the state controls of a
 * negated state verb protect only their own state.
 */
function protectStrictSlot(input: {
    slot: Slot;
    reading: SlotReading;
    found: Accumulator;
    targetTrackIds: ReadonlySet<string>;
    references: readonly NamedRange[];
    vcaGroups: ReadonlyMap<string, readonly string[]>;
}): string[] {
    const { slot, reading, found, targetTrackIds, references, vcaGroups } = input;
    if (slot.exempts || !slot.strict) {
        return [];
    }
    protectionAccumulator.protectBoundMembers(reading.bound, found, targetTrackIds, slot.otherwise);
    const stateControls = readStateControls(slot);
    for (const trackId of slotReferences.readVcaMemberTracks(
        references,
        slot,
        vcaGroups,
        reading.unreadContinuations
    )) {
        protectionAccumulator.protectControls(found, trackId, stateControls);
    }
    return [...found.wholeTrackIds];
}

/** The guards and readings a negated state verb gives one protection slot. */
export const stateProtectionReading = {
    keepOnlyStateVerb,
    readStateControls,
    readResolvedStateClause,
    protectStrictSlot,
} as const;
