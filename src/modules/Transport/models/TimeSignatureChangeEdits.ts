import { BEAT_EPSILON } from './TempoMap';
import { type TimeSignatureChange } from './TimeSignatureMap';

/** The meter denominators the project accepts for its time signature. */
export const TIME_SIGNATURE_DENOMINATORS = [2, 4, 8, 16] as const;

export const MIN_TIME_SIGNATURE_NUMERATOR = 1;
export const MAX_TIME_SIGNATURE_NUMERATOR = 32;

/**
 * The id a change added at `beat` carries. It is deterministically derived from `beat` and avoids
 * any id already present in `existing` (for example after Insert/Delete/Duplicate Time shifts an
 * earlier change off `beat`), so `describe()`, `execute()`, and session-entry validation all derive
 * the exact same unique id.
 */
export function timeSignatureChangeIdAt(beat: number, existing: readonly TimeSignatureChange[] = []): string {
    const base = `ts-${String(beat)}`;
    if (!existing.some((change) => change.id === base)) {
        return base;
    }
    const usedIds = new Set(existing.map((change) => change.id));
    let suffix = 2;
    while (usedIds.has(`${base}-${String(suffix)}`)) {
        suffix += 1;
    }
    return `${base}-${String(suffix)}`;
}

export function findTimeSignatureChangeAt(
    changes: readonly TimeSignatureChange[],
    beat: number
): TimeSignatureChange | undefined {
    return changes.find((change) => Math.abs(change.beat - beat) <= BEAT_EPSILON);
}

/** The list after setting the meter at `beat`: an existing change there keeps its id and beat. */
export function addTimeSignatureChangeTo(
    changes: readonly TimeSignatureChange[],
    beat: number,
    numerator: number,
    denominator: number
): TimeSignatureChange[] {
    if (findTimeSignatureChangeAt(changes, beat)) {
        return changes.map((change) =>
            Math.abs(change.beat - beat) <= BEAT_EPSILON ? { ...change, numerator, denominator } : change
        );
    }
    const added: TimeSignatureChange = { id: timeSignatureChangeIdAt(beat, changes), beat, numerator, denominator };
    return [...changes, added].toSorted((left, right) => left.beat - right.beat);
}

export function removeTimeSignatureChangeFrom(
    changes: readonly TimeSignatureChange[],
    beat: number
): TimeSignatureChange[] {
    return changes.filter((change) => Math.abs(change.beat - beat) > BEAT_EPSILON);
}

/** Whether two change lists hold the same changes, id for id, in the same order. */
export function timeSignatureChangesEqual(
    left: readonly TimeSignatureChange[],
    right: readonly TimeSignatureChange[]
): boolean {
    return (
        left.length === right.length &&
        left.every((change, index) => {
            const other = right[index];
            return (
                other !== undefined &&
                change.id === other.id &&
                change.beat === other.beat &&
                change.numerator === other.numerator &&
                change.denominator === other.denominator
            );
        })
    );
}
