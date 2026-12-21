import { defaultTransportState, transportStore } from '../../stores/transportStore';

import type { TempoChange } from '../../stores/tempoMapStore';
import type { TimeSignatureChange } from '../../stores/timeSignatureMapStore';

export type DuplicateTimelineMapTimeOperation = {
    type: 'duplicate';
    startBeat: number;
    endBeat: number;
};

export type TimelineChange = {
    beat: number;
};

export type Ramp = {
    ramping: TempoChange;
    target: TempoChange;
};

export type PreparedChanges<TChange extends TimelineChange> =
    | { status: 'invalid' }
    | {
          status: 'valid';
          hasChanges: boolean;
          changes: TChange[];
      };

function isFiniteNonNegative(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

// Inserting time classifies against the exact insert point, as the arrangement
// classifies clips and markers: a change before it is kept and every other one
// moves by exactly the inserted span. A tolerance here would move a change a
// whole span away from material sitting on its own beat.
function isBeforeInsertPoint(beat: number, atBeat: number): boolean {
    return beat < atBeat;
}

// The later entry wins a tie, as the sorted view the map readers use does.
function lastChangeAtOrBefore<TChange extends TimelineChange>(
    changes: readonly TChange[],
    beat: number
): TChange | undefined {
    let governing: TChange | undefined;
    for (const change of changes) {
        if (change.beat <= beat && (!governing || change.beat >= governing.beat)) {
            governing = change;
        }
    }
    return governing;
}

function firstChange<TChange extends TimelineChange>(changes: readonly TChange[]): TChange | undefined {
    let first: TChange | undefined;
    for (const change of changes) {
        if (!first || change.beat < first.beat) {
            first = change;
        }
    }
    return first;
}

// The earliest change strictly after a beat, keeping the first entry on a tie.
function findFirstChangeAfter<TChange extends TimelineChange>(
    changes: readonly TChange[],
    beat: number
): TChange | undefined {
    let target: TChange | undefined;
    for (const change of changes) {
        if (change.beat > beat && (!target || change.beat < target.beat)) {
            target = change;
        }
    }
    return target;
}

// The last change kept before a bound, when it is linear, and the first change
// after it, which it ramps toward ("arrive at the first, govern from the last").
function findRampInto(original: readonly TempoChange[], isKept: (beat: number) => boolean): Ramp | null {
    let ramping: TempoChange | undefined;
    for (const change of original) {
        if (isKept(change.beat) && (!ramping || change.beat >= ramping.beat)) {
            ramping = change;
        }
    }
    if (!ramping || ramping.curve !== 'linear') {
        return null;
    }
    const target = findFirstChangeAfter(original, ramping.beat);
    return target ? { ramping, target } : null;
}

// A ramp never reads past its own ends: a target within tolerance before the
// bound is on it, and its tempo is where the ramp has arrived by then.
function readRampValueAt({ ramping, target }: Ramp, beat: number): number {
    const progress = Math.min(1, Math.max(0, (beat - ramping.beat) / (target.beat - ramping.beat)));
    return ramping.tempo + (target.tempo - ramping.tempo) * progress;
}

function meterBarBeats(change: TimeSignatureChange): number {
    return (change.numerator * 4) / change.denominator;
}

// With no explicit change at or before the span end the project's own meter
// governs from beat 0, and it is carried like any other.
function readImpliedTimeSignature(): TimeSignatureChange {
    return {
        id: 'implied-time-signature',
        beat: 0,
        numerator: transportStore.value?.timeSignatureNumerator ?? defaultTransportState.timeSignatureNumerator,
        denominator: transportStore.value?.timeSignatureDenominator ?? defaultTransportState.timeSignatureDenominator,
    };
}

export const duplicateTimelineMapShared = {
    findFirstChangeAfter,
    findRampInto,
    firstChange,
    isBeforeInsertPoint,
    isFiniteNonNegative,
    lastChangeAtOrBefore,
    meterBarBeats,
    readImpliedTimeSignature,
    readRampValueAt,
};
