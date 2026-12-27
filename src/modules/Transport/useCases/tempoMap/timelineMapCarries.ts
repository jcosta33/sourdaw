import { BEAT_EPSILON, createTempoChange, getTempoAtBeat } from '../../models/TempoMap';
import { createTimeSignatureChange } from '../../models/TimeSignatureMap';

import { type TimelineChange, duplicateTimelineMapShared } from './duplicateTimelineMapShared';

import type { TempoChange } from '../../stores/tempoMapStore';
import type { TimeSignatureChange } from '../../stores/timeSignatureMapStore';

const {
    findRampInto,
    firstChange,
    isBeforeInsertPoint,
    lastChangeAtOrBefore,
    meterBarBeats,
    readImpliedTimeSignature,
    readRampValueAt,
} = duplicateTimelineMapShared;

export type CarryAcrossDeletionInput<TChange extends TimelineChange> = {
    original: readonly TChange[];
    remaining: readonly TChange[];
    startBeat: number;
    endBeat: number;
};

export type CarriedChanges<TChange extends TimelineChange> = {
    // Land before any change already on their beat.
    arrivals: TChange[];
    // Land after any change already on their beat.
    carried: TChange[];
};

export type CarryAcrossDeletion<TChange extends TimelineChange> = (
    input: CarryAcrossDeletionInput<TChange>
) => CarriedChanges<TChange>;

export type CarryAcrossInsertionInput<TChange extends TimelineChange> = {
    original: readonly TChange[];
    atBeat: number;
    durationBeats: number;
};

export type CarryAcrossInsertion<TChange extends TimelineChange> = (
    input: CarryAcrossInsertionInput<TChange>
) => CarriedChanges<TChange>;

// The tolerance decides which side of a bound a change falls on, and nothing
// else: a change within BEAT_EPSILON of a bound is on it. The bounds themselves
// never move, so the span the maps lose is exactly the span the content loses.
function isBeforeCut(beat: number, startBeat: number): boolean {
    return beat < startBeat - BEAT_EPSILON;
}

function isPastCut(beat: number, endBeat: number): boolean {
    return beat >= endBeat - BEAT_EPSILON;
}

// Shifted by exactly the span the content moves by. A beat that lands within
// BEAT_EPSILON of the start is on the cut and goes exactly there, so every
// change on the cut shares the start's beat and none sits a float step off it.
function shiftPastCut(beat: number, startBeat: number, endBeat: number): number {
    const shiftedBeat = beat - (endBeat - startBeat);
    return shiftedBeat - startBeat <= BEAT_EPSILON ? startBeat : shiftedBeat;
}

// Exact: once classified, a remaining change is on the cut only by sitting
// exactly on the start, and every other one is more than BEAT_EPSILON from it.
function hasChangeAtBeat(changes: readonly TimelineChange[], beat: number): boolean {
    return changes.some((change) => change.beat === beat);
}

// Removing time removes the span and never changes the tempo of what remains,
// so the tempo in force at the span's end must be in force from its start.
// A ramp cut mid-way carries the value reached at the end and keeps its curve,
// so the rest of the ramp keeps its slope.
// A value read at the start only holds where the map is steady there: a linear
// change with a later change to ramp toward is still moving, so one matching
// sample says nothing about the beats that follow.
function isTempoSteadyAt(remaining: readonly TempoChange[], beat: number): boolean {
    const governing = lastChangeAtOrBefore(remaining, beat);
    return !governing || governing.curve === 'instant' || !remaining.some((change) => change.beat > beat);
}

function carryTempoToSpanStart(input: CarryAcrossDeletionInput<TempoChange>): TempoChange | null {
    if (hasChangeAtBeat(input.remaining, input.startBeat)) {
        return null;
    }
    return carryTempoValueToSpanStart(input);
}

function carryTempoValueToSpanStart({
    original,
    remaining,
    startBeat,
    endBeat,
}: CarryAcrossDeletionInput<TempoChange>): TempoChange | null {
    const governingAtEnd = lastChangeAtOrBefore(original, endBeat);
    if (!governingAtEnd) {
        return null;
    }
    const tempoAtEnd = getTempoAtBeat(original, endBeat, governingAtEnd.tempo);
    const rampStartsInsideSpan = governingAtEnd.curve === 'linear' && !isBeforeCut(governingAtEnd.beat, startBeat);
    const rampContinuesPastEnd = original.some((change) => change.beat > endBeat);
    // A ramp that begins inside the span and is still in motion at its end only
    // survives as a ramp when the carried change keeps it, even where the value
    // happens to match: without it the remaining map reads flat up to the next change.
    const carriesRamp = rampStartsInsideSpan && rampContinuesPastEnd;
    const holdsAtStart =
        remaining.length > 0 &&
        isTempoSteadyAt(remaining, startBeat) &&
        getTempoAtBeat(remaining, startBeat, tempoAtEnd) === tempoAtEnd;
    if (!carriesRamp && holdsAtStart) {
        return null;
    }
    return createTempoChange(startBeat, tempoAtEnd, governingAtEnd.curve);
}

// Before its first change a tempo map reads that change's tempo. When the span
// removes the first change and nothing remains before the span, the beats ahead
// of it would fall back to whatever now comes first, so the old first tempo is
// kept at beat 0.
function keepLeadInTempo(
    { original, remaining, startBeat, endBeat }: CarryAcrossDeletionInput<TempoChange>,
    carried: TempoChange | null
): TempoChange | null {
    const oldFirst = firstChange(original);
    if (
        startBeat <= 0 ||
        !oldFirst ||
        isBeforeCut(oldFirst.beat, startBeat) ||
        isPastCut(oldFirst.beat, endBeat) ||
        remaining.some((change) => change.beat < startBeat)
    ) {
        return null;
    }
    const newFirst = firstChange(carried ? [...remaining, carried] : remaining);
    if (newFirst?.tempo === oldFirst.tempo) {
        return null;
    }
    return createTempoChange(0, oldFirst.tempo, 'instant');
}

// The tempo a ramp that is under way at the span start has reached there, read
// along the slope it already has: the last change before the span, when it is
// linear and has a change to ramp toward. Null when nothing ramps into the span.
// A target within tolerance below the start is on the cut and removed with it,
// so the ramp is read along its line up to the start rather than held at the
// target's tempo, which would re-aim the ramp before the cut.
function readRampReachedAtSpanStart(original: readonly TempoChange[], startBeat: number): number | null {
    const ramp = findRampInto(original, (beat) => isBeforeCut(beat, startBeat));
    return ramp ? readRampValueAt(ramp, startBeat) : null;
}

// Inserting time never changes the tempo before the insert point, and the
// inserted span holds the tempo in force there. A ramp under way at the point
// would otherwise be re-aimed at its target's shifted beat and run more slowly
// before it, so it arrives at the point on its own slope, at an instant change
// holding the value it reached. A target past the point is resumed from the span
// end by a linear change holding that value, so the rest of the ramp keeps its
// slope; a target on the point moves to the span end itself and governs from there.
function carryTempoAcrossInsertion({
    original,
    atBeat,
    durationBeats,
}: CarryAcrossInsertionInput<TempoChange>): CarriedChanges<TempoChange> {
    const endBeat = atBeat + durationBeats;
    const ramp = findRampInto(original, (beat) => isBeforeInsertPoint(beat, atBeat));
    if (endBeat === atBeat || !ramp || ramp.ramping.tempo === ramp.target.tempo) {
        return { arrivals: [], carried: [] };
    }
    const reached = readRampValueAt(ramp, atBeat);
    const arrival = createTempoChange(atBeat, reached, 'instant');
    // A target the shift puts on the span end (it was on the point, or a rounding step
    // past it) arrives there itself, and a continuation on its beat would govern after it.
    if (ramp.target.beat + durationBeats <= endBeat) {
        return { arrivals: [arrival], carried: [] };
    }
    return { arrivals: [arrival], carried: [createTempoChange(endBeat, reached, 'linear')] };
}

// Removing time never changes the tempo before the cut. A ramp that crosses the
// cut would otherwise be re-aimed at whatever now follows it, so it arrives at
// the cut on its own slope, at an instant change holding the value it reached,
// and the tempo steps there to the one carried from the span end.
function arriveAtSpanStart(
    input: CarryAcrossDeletionInput<TempoChange>,
    carried: TempoChange | null
): TempoChange | null {
    const reached = readRampReachedAtSpanStart(input.original, input.startBeat);
    if (reached === null) {
        return null;
    }
    const firstAtStart = carried ?? input.remaining.find((change) => change.beat === input.startBeat);
    if (firstAtStart?.tempo === reached) {
        return null;
    }
    return createTempoChange(input.startBeat, reached, 'instant');
}

function carryTempoAcrossDeletion(input: CarryAcrossDeletionInput<TempoChange>): CarriedChanges<TempoChange> {
    const provisional = carryTempoToSpanStart(input);
    const leadIn = keepLeadInTempo(input, provisional);
    if (leadIn) {
        // The lead-in tempo now reads at the span start, so whether the start already
        // holds the tempo in force at the span end is decided on the map that has it.
        const carried = carryTempoToSpanStart({ ...input, remaining: [...input.remaining, leadIn] });
        return { arrivals: [], carried: carried ? [leadIn, carried] : [leadIn] };
    }
    const arrival = arriveAtSpanStart(input, provisional);
    if (!arrival) {
        return { arrivals: [], carried: provisional ? [provisional] : [] };
    }
    // The arrival now reads at the span start, so whether the start already
    // holds the tempo in force at the span end is decided on the map that has it.
    if (hasChangeAtBeat(input.remaining, input.startBeat)) {
        return { arrivals: [arrival], carried: [] };
    }
    const carried = carryTempoValueToSpanStart({ ...input, remaining: [...input.remaining, arrival] });
    return { arrivals: [arrival], carried: carried ? [carried] : [] };
}

function isMeterBarStart(change: TimeSignatureChange, beat: number): boolean {
    const bars = (beat - change.beat) / meterBarBeats(change);
    return Math.abs(bars - Math.round(bars)) * meterBarBeats(change) <= BEAT_EPSILON;
}

// Bars are counted from the change that opens them, so material after the cut
// keeps its bar positions only if the carried meter opens where an old downbeat
// of the governing meter lands once the span is gone. Between the span start and
// that beat the meter before the span continues, as a partial bar. Null when no
// downbeat of the governing meter falls before the next change. A downbeat that
// lands on the next change has no successor to use: the change that is already
// there opens its own bar, and a later downbeat of this meter would sit past it.
function findShiftedDownbeat(
    governing: TimeSignatureChange,
    { original, startBeat, endBeat }: CarryAcrossDeletionInput<TimeSignatureChange>
): number | null {
    const barBeats = meterBarBeats(governing);
    const nextChange = Math.min(
        Infinity,
        ...original.filter((change) => change.beat > endBeat).map(({ beat }) => beat)
    );
    const downbeat = governing.beat + Math.ceil((endBeat - governing.beat - BEAT_EPSILON) / barBeats) * barBeats;
    if (downbeat >= nextChange - BEAT_EPSILON) {
        return null;
    }
    return shiftPastCut(downbeat, startBeat, endBeat);
}

function carryTimeSignatureAcrossDeletion(
    input: CarryAcrossDeletionInput<TimeSignatureChange>
): CarriedChanges<TimeSignatureChange> {
    return { arrivals: [], carried: carryTimeSignatureToSpanStart(input) };
}

function carryTimeSignatureToSpanStart(input: CarryAcrossDeletionInput<TimeSignatureChange>): TimeSignatureChange[] {
    const { original, remaining, startBeat, endBeat } = input;
    if (hasChangeAtBeat(remaining, startBeat)) {
        return [];
    }
    const explicitAtEnd = lastChangeAtOrBefore(original, endBeat);
    const implied = readImpliedTimeSignature();
    const impliedAtStart = explicitAtEnd ? undefined : implied;
    const governingAtEnd = explicitAtEnd ?? implied;
    const shiftedDownbeat = findShiftedDownbeat(governingAtEnd, input);
    const carriedBeat = shiftedDownbeat ?? startBeat;
    const governingAtCarriedBeat = lastChangeAtOrBefore(remaining, carriedBeat) ?? impliedAtStart;
    if (
        governingAtCarriedBeat &&
        governingAtCarriedBeat.numerator === governingAtEnd.numerator &&
        governingAtCarriedBeat.denominator === governingAtEnd.denominator &&
        (shiftedDownbeat === null || isMeterBarStart(governingAtCarriedBeat, carriedBeat))
    ) {
        return [];
    }
    return [createTimeSignatureChange(carriedBeat, governingAtEnd.numerator, governingAtEnd.denominator)];
}

// Bars are counted from the change that opens them, so moved material keeps its
// beat in the bar only if the meter in force at the point restarts its bar grid
// exactly `durationBeats` after the old one. The grid starts at the bar start `B`
// at or before the point, which lands at `B + durationBeats`; the bar the point
// falls in runs on, as a partial bar, up to that beat. When that beat is not
// before the point it is where the meter is carried, so every moved position,
// not only the downbeats, keeps its beat. When the span is shorter than the gap
// back to `B` the beat is before the point, in material that does not move, and
// the grid resumes at the first downbeat at or after the point instead, shifted
// by the span: only the downbeats of the moved material are kept then.
// Nothing is carried when the shifted grid already has a downbeat there (the
// span is a whole number of bars), when a change that shifts onto it opens its
// own bar, or, in the fallback, when a change at or before that downbeat does.
function carryTimeSignatureAcrossInsertion(
    input: CarryAcrossInsertionInput<TimeSignatureChange>
): CarriedChanges<TimeSignatureChange> {
    const { original, atBeat, durationBeats } = input;
    const governing = lastChangeAtOrBefore(original, atBeat) ?? readImpliedTimeSignature();
    const barBeats = meterBarBeats(governing);
    const barStart = governing.beat + Math.floor((atBeat - governing.beat + BEAT_EPSILON) / barBeats) * barBeats;
    const carriedBeat =
        barStart + durationBeats >= atBeat ? barStart + durationBeats : findShiftedFirstDownbeat(input, governing);
    if (carriedBeat === null || isMeterBarStart(governing, carriedBeat)) {
        return { arrivals: [], carried: [] };
    }
    const opensItsOwnBar = original.some(
        (change) => change.beat >= atBeat && Math.abs(change.beat + durationBeats - carriedBeat) <= BEAT_EPSILON
    );
    if (opensItsOwnBar) {
        return { arrivals: [], carried: [] };
    }
    return {
        arrivals: [],
        carried: [createTimeSignatureChange(carriedBeat, governing.numerator, governing.denominator)],
    };
}

// The first downbeat of the governing meter at or after the point, shifted by the
// span. Null when a change at or before that downbeat opens a bar of its own
// there, so the meter has nothing to carry.
function findShiftedFirstDownbeat(
    { original, atBeat, durationBeats }: CarryAcrossInsertionInput<TimeSignatureChange>,
    governing: TimeSignatureChange
): number | null {
    const barBeats = meterBarBeats(governing);
    const firstDownbeat = governing.beat + Math.ceil((atBeat - governing.beat - BEAT_EPSILON) / barBeats) * barBeats;
    const nextChange = Math.min(
        Infinity,
        ...original.filter((change) => change.beat >= atBeat).map(({ beat }) => beat)
    );
    if (firstDownbeat >= nextChange - BEAT_EPSILON) {
        return null;
    }
    return firstDownbeat + durationBeats;
}

export const timelineMapCarries = {
    isBeforeCut,
    isPastCut,
    shiftPastCut,
    carryTempoAcrossDeletion,
    carryTempoAcrossInsertion,
    carryTimeSignatureAcrossDeletion,
    carryTimeSignatureAcrossInsertion,
};
