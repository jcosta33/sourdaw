/** What combining two readings asks of a slot. */
type CombinedSlot = {
    lead: string | null;
    start: number;
    end: number;
    strict: boolean;
    exempts: boolean;
    clause: { start: number };
};

/** A protection with the carve-outs after it that only exempt from it, which are never split. */
type Unit<Slot> = [Slot, ...Slot[]];

function groupUnits<Slot extends CombinedSlot>(slots: readonly Slot[]): Unit<Slot>[] {
    const units: Unit<Slot>[] = [];
    for (const slot of slots) {
        const last = units.at(-1);
        if (slot.exempts && last !== undefined) {
            last.push(slot);
        } else {
            units.push([slot]);
        }
    }
    return units;
}

/** Whether two units are one reading: as many slots, each with the same clause start, range and exemption. */
function isSameReading(added: Unit<CombinedSlot>, kept: Unit<CombinedSlot>): boolean {
    return (
        added.length === kept.length &&
        added.every((slot, index) => {
            const other = kept[index];
            return (
                other !== undefined &&
                slot.clause.start === other.clause.start &&
                slot.start === other.start &&
                slot.end === other.end &&
                slot.exempts === other.exempts
            );
        })
    );
}

/**
 * Whether an added unit states a kept one again. Either both are the same reading slot for slot, carve-outs included, or
 * the kept protection has an opening word and the added one starts in the same clause and has the same end or closes
 * nothing.
 */
function repeats(added: Unit<CombinedSlot>, kept: Unit<CombinedSlot>): boolean {
    if (isSameReading(added, kept)) {
        return true;
    }
    const [addedProtection] = added;
    const [keptProtection] = kept;
    return (
        keptProtection.lead !== null &&
        keptProtection.clause.start === addedProtection.clause.start &&
        (keptProtection.end === addedProtection.end || !addedProtection.strict)
    );
}

/**
 * Every closed protection of the base reading, plus each protection of the added reading that does not repeat one of
 * them, so the added reading only adds. Ordered by clause start, an added protection first where two share one.
 */
export function combineProtectionReadings<Slot extends CombinedSlot>(
    base: readonly Slot[],
    added: readonly Slot[]
): Slot[] {
    const kept = groupUnits(base).filter(([protection]) => protection.strict);
    const beside = groupUnits(added).filter((unit) => !kept.some((other) => repeats(unit, other)));
    return [...beside, ...kept].toSorted(([left], [right]) => left.clause.start - right.clause.start).flat();
}
