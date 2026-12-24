import { type Accumulator } from './protectionAccumulator';
import { type Range, type Slot } from './readProtectionSlots';
import { type SlotReading } from './SlotReading';

function hasResolvedTrackOwners(reading: SlotReading, requireUniqueTrackOwners: boolean | undefined): boolean {
    return (
        reading.complete && (!requireUniqueTrackOwners || reading.uniqueTrackOwners) && reading.unresolved.length === 0
    );
}

export function resolveCompletedTrackClauseRange(input: {
    slot: Slot;
    reading: SlotReading;
    found: Accumulator;
    carvesOutTrack: boolean;
    requireUniqueTrackOwners: boolean | undefined;
}): Range | null {
    const { slot, reading, found, carvesOutTrack, requireUniqueTrackOwners } = input;
    if (slot.completeRange === null) {
        return null;
    }
    const resolvesOwner = found.wholeTrackIds.size > 0 || found.controls.size > 0 || carvesOutTrack;
    if (
        hasResolvedTrackOwners(reading, requireUniqueTrackOwners) &&
        resolvesOwner &&
        (reading.controls.length === 0 || carvesOutTrack)
    ) {
        return slot.completeRange;
    }
    return null;
}
