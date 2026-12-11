import { BEAT_EPSILON } from './TempoMap';
import { type TimeSignatureChange } from './TimeSignatureMap';

/** The meter denominators the project accepts for its time signature. */
export const TIME_SIGNATURE_DENOMINATORS = [2, 4, 8, 16] as const;

export const MIN_TIME_SIGNATURE_NUMERATOR = 1;
export const MAX_TIME_SIGNATURE_NUMERATOR = 32;

/**
 * The id a change at `beat` carries. It is derived from the beat, not drawn, because a change is
 * identified by where it sits (one per beat), and a describe that records the list a write will
 * leave must name the very ids the write stores for its undo to find them.
 */
export function timeSignatureChangeIdAt(beat: number): string {
    return `ts-${String(beat)}`;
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
    const added: TimeSignatureChange = { id: timeSignatureChangeIdAt(beat), beat, numerator, denominator };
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
