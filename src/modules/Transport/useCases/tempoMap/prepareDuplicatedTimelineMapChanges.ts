import { BEAT_EPSILON, createTempoChange } from '../../models/TempoMap';
import { createTimeSignatureChange } from '../../models/TimeSignatureMap';

import {
    type DuplicateTimelineMapTimeOperation,
    type PreparedChanges,
    type Ramp,
    type TimelineChange,
    duplicateTimelineMapShared,
} from './duplicateTimelineMapShared';

import type { TempoChange } from '../../stores/tempoMapStore';
import type { TimeSignatureChange } from '../../stores/timeSignatureMapStore';

const {
    findFirstChangeAfter,
    findRampInto,
    firstChange,
    isBeforeInsertPoint,
    isFiniteNonNegative,
    lastChangeAtOrBefore,
    meterBarBeats,
    readImpliedTimeSignature,
    readRampValueAt,
} = duplicateTimelineMapShared;

type DuplicationPartition<TChange extends TimelineChange> =
    | { status: 'invalid' }
    | {
          status: 'valid';
          keptBeforeEnd: TChange[];
          interiorSource: TChange[];
          shiftedAfterEnd: TChange[];
          shiftedHasChanges: boolean;
      };

function partitionForDuplication<TChange extends TimelineChange>(
    original: readonly TChange[],
    startBeat: number,
    endBeat: number,
    durationBeats: number
): DuplicationPartition<TChange> {
    const keptBeforeEnd: TChange[] = [];
    const interiorSource: TChange[] = [];
    const shiftedAfterEnd: TChange[] = [];
    let shiftedHasChanges = false;

    for (const change of original) {
        if (isBeforeInsertPoint(change.beat, endBeat)) {
            keptBeforeEnd.push(change);
            if (change.beat > startBeat) {
                interiorSource.push(change);
            }
            continue;
        }

        const shiftedBeat = change.beat + durationBeats;
        if (!isFiniteNonNegative(shiftedBeat)) {
            return { status: 'invalid' };
        }
        if (shiftedBeat !== change.beat) {
            shiftedHasChanges = true;
            shiftedAfterEnd.push({ ...change, beat: shiftedBeat });
        } else {
            shiftedAfterEnd.push(change);
        }
    }

    return { status: 'valid', keptBeforeEnd, interiorSource, shiftedAfterEnd, shiftedHasChanges };
}

function copyDuplicatedInteriorChanges<TChange extends TimelineChange>(
    interiorSource: readonly TChange[],
    durationBeats: number,
    copyChange: (beat: number, source: TChange) => TChange
): TChange[] | null {
    const copiedInterior: TChange[] = [];
    for (const change of interiorSource.toSorted((left, right) => left.beat - right.beat)) {
        const copiedBeat = change.beat + durationBeats;
        if (!isFiniteNonNegative(copiedBeat)) {
            return null;
        }
        copiedInterior.push(copyChange(copiedBeat, change));
    }
    return copiedInterior;
}

function resolveDuplicateStartTempoState(
    original: readonly TempoChange[],
    startBeat: number,
    leadTempo: number
): { tempo: number; curve: TempoChange['curve'] } {
    const governingAtStart = lastChangeAtOrBefore(original, startBeat);
    if (!governingAtStart) {
        return { tempo: leadTempo, curve: 'instant' };
    }
    const targetAfterStart = findFirstChangeAfter(original, startBeat);
    if (governingAtStart.curve === 'linear' && targetAfterStart && targetAfterStart.tempo !== governingAtStart.tempo) {
        return {
            tempo: readRampValueAt({ ramping: governingAtStart, target: targetAfterStart }, startBeat),
            curve: 'linear',
        };
    }
    return { tempo: governingAtStart.tempo, curve: 'instant' };
}

function resolveDuplicateEndTempoArrival(
    original: readonly TempoChange[],
    keptBeforeEnd: readonly TempoChange[],
    endBeat: number,
    leadTempo: number
): { nonFlatRampIntoEnd: Ramp | null; arrivingAtEnd: number; lastKeptIsLinear: boolean } {
    const lastKept = lastChangeAtOrBefore(keptBeforeEnd, endBeat);
    const lastKeptIsLinear = lastKept?.curve === 'linear';
    const rampIntoEnd = findRampInto(original, (beat) => isBeforeInsertPoint(beat, endBeat));
    if (rampIntoEnd && rampIntoEnd.ramping.tempo !== rampIntoEnd.target.tempo) {
        return {
            nonFlatRampIntoEnd: rampIntoEnd,
            arrivingAtEnd: readRampValueAt(rampIntoEnd, endBeat),
            lastKeptIsLinear,
        };
    }
    const arrivingAtEnd = lastKept?.tempo ?? leadTempo;
    return { nonFlatRampIntoEnd: null, arrivingAtEnd, lastKeptIsLinear };
}

function buildDuplicateTempoBoundaryChanges(input: {
    endBeat: number;
    durationBeats: number;
    startTempo: number;
    startCurve: TempoChange['curve'];
    arrivingAtEnd: number;
    nonFlatRampIntoEnd: Ramp | null;
    lastKeptIsLinear: boolean;
}): { atEnd: TempoChange[]; atCopyEnd: TempoChange[] } {
    const { endBeat, durationBeats, startTempo, startCurve, arrivingAtEnd, nonFlatRampIntoEnd, lastKeptIsLinear } =
        input;
    const atEnd: TempoChange[] = [];
    if (nonFlatRampIntoEnd) {
        if (startTempo !== arrivingAtEnd) {
            atEnd.push(createTempoChange(endBeat, arrivingAtEnd, 'instant'));
        }
        atEnd.push(createTempoChange(endBeat, startTempo, startCurve));
    } else if (startTempo !== arrivingAtEnd || startCurve === 'linear' || lastKeptIsLinear) {
        if (lastKeptIsLinear && startTempo !== arrivingAtEnd) {
            atEnd.push(createTempoChange(endBeat, arrivingAtEnd, 'instant'));
        }
        atEnd.push(createTempoChange(endBeat, startTempo, startCurve));
    }

    const atCopyEnd: TempoChange[] = [];
    if (nonFlatRampIntoEnd && nonFlatRampIntoEnd.target.beat > endBeat) {
        atCopyEnd.push(createTempoChange(endBeat + durationBeats, arrivingAtEnd, 'linear'));
    }
    return { atEnd, atCopyEnd };
}

function prepareDuplicatedTempoChanges(
    original: readonly TempoChange[],
    operation: DuplicateTimelineMapTimeOperation
): PreparedChanges<TempoChange> {
    const first = firstChange(original);
    if (!first) {
        return { status: 'valid', hasChanges: false, changes: [] };
    }

    const { startBeat, endBeat } = operation;
    const durationBeats = endBeat - startBeat;
    const partitioned = partitionForDuplication(original, startBeat, endBeat, durationBeats);
    if (partitioned.status === 'invalid') {
        return { status: 'invalid' };
    }

    const { keptBeforeEnd, interiorSource, shiftedAfterEnd, shiftedHasChanges } = partitioned;
    const { tempo: startTempo, curve: startCurve } = resolveDuplicateStartTempoState(original, startBeat, first.tempo);
    const { nonFlatRampIntoEnd, arrivingAtEnd, lastKeptIsLinear } = resolveDuplicateEndTempoArrival(
        original,
        keptBeforeEnd,
        endBeat,
        first.tempo
    );
    const { atEnd, atCopyEnd } = buildDuplicateTempoBoundaryChanges({
        endBeat,
        durationBeats,
        startTempo,
        startCurve,
        arrivingAtEnd,
        nonFlatRampIntoEnd,
        lastKeptIsLinear,
    });
    const copiedInterior = copyDuplicatedInteriorChanges(interiorSource, durationBeats, (beat, change) =>
        createTempoChange(beat, change.tempo, change.curve)
    );
    if (!copiedInterior) {
        return { status: 'invalid' };
    }

    const hasChanges = shiftedHasChanges || atEnd.length > 0 || copiedInterior.length > 0 || atCopyEnd.length > 0;
    if (!hasChanges) {
        return { status: 'valid', hasChanges: false, changes: [...original] };
    }
    return {
        status: 'valid',
        hasChanges: true,
        changes: [...keptBeforeEnd, ...atEnd, ...copiedInterior, ...atCopyEnd, ...shiftedAfterEnd],
    };
}

function hasSameMeterPhase(
    changeA: TimeSignatureChange,
    beatA: number,
    changeB: TimeSignatureChange,
    beatB: number
): boolean {
    const barBeats = meterBarBeats(changeA);
    const diffBars = (beatB - changeB.beat - (beatA - changeA.beat)) / barBeats;
    return Math.abs(diffBars - Math.round(diffBars)) * barBeats <= BEAT_EPSILON;
}

function hasValidMeterOverflowAfterStart(
    original: readonly TimeSignatureChange[],
    startBeat: number,
    durationBeats: number
): boolean {
    return original.every((change) => change.beat <= startBeat || isFiniteNonNegative(change.beat + durationBeats));
}

function buildDuplicateMeterEndChanges(
    original: readonly TimeSignatureChange[],
    keptBeforeEnd: readonly TimeSignatureChange[],
    startBeat: number,
    endBeat: number
): TimeSignatureChange[] {
    const implied = readImpliedTimeSignature();
    const governingAtStart = lastChangeAtOrBefore(original, startBeat) ?? implied;
    const governingBeforeEnd = lastChangeAtOrBefore(keptBeforeEnd, endBeat) ?? implied;
    const matchesMeterAndPhase =
        governingAtStart.numerator === governingBeforeEnd.numerator &&
        governingAtStart.denominator === governingBeforeEnd.denominator &&
        hasSameMeterPhase(governingAtStart, startBeat, governingBeforeEnd, endBeat);
    if (matchesMeterAndPhase) {
        return [];
    }
    return [createTimeSignatureChange(endBeat, governingAtStart.numerator, governingAtStart.denominator)];
}

function prepareDuplicatedTimeSignatureChanges(
    original: readonly TimeSignatureChange[],
    operation: DuplicateTimelineMapTimeOperation,
    insertFallback: (
        original: readonly TimeSignatureChange[],
        atBeat: number,
        durationBeats: number
    ) => PreparedChanges<TimeSignatureChange>
): PreparedChanges<TimeSignatureChange> {
    const { startBeat, endBeat } = operation;
    const durationBeats = endBeat - startBeat;
    if (!hasValidMeterOverflowAfterStart(original, startBeat, durationBeats)) {
        return { status: 'invalid' };
    }

    const hasChangeInside = original.some((change) => change.beat >= startBeat && change.beat < endBeat);
    if (!hasChangeInside) {
        return insertFallback(original, endBeat, durationBeats);
    }

    const partitioned = partitionForDuplication(original, startBeat, endBeat, durationBeats);
    if (partitioned.status === 'invalid') {
        return { status: 'invalid' };
    }

    const { keptBeforeEnd, interiorSource, shiftedAfterEnd, shiftedHasChanges } = partitioned;
    const atEnd = buildDuplicateMeterEndChanges(original, keptBeforeEnd, startBeat, endBeat);
    const copiedInterior = copyDuplicatedInteriorChanges(interiorSource, durationBeats, (beat, change) =>
        createTimeSignatureChange(beat, change.numerator, change.denominator)
    );
    if (!copiedInterior) {
        return { status: 'invalid' };
    }

    const hasChanges = shiftedHasChanges || atEnd.length > 0 || copiedInterior.length > 0;
    if (!hasChanges) {
        return { status: 'valid', hasChanges: false, changes: [...original] };
    }
    return {
        status: 'valid',
        hasChanges: true,
        changes: [...keptBeforeEnd, ...atEnd, ...copiedInterior, ...shiftedAfterEnd],
    };
}

export const duplicatedTimelineMapChanges = {
    prepareDuplicatedTempoChanges,
    prepareDuplicatedTimeSignatureChanges,
};
