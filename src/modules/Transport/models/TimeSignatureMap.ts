export type TimeSignatureChange = {
    id: string;
    beat: number;
    numerator: number;
    denominator: number;
};

/**
 * Beat-ordered view of a change list, keyed by the list's own identity — same
 * contract and same reason as the tempo map's cache: the metronome resolves the
 * meter for every click it schedules, and the map is only ever written by
 * replacement, so a list that is identical is also unchanged. The returned array
 * is shared and must be treated as read-only.
 */
const sortedTimeSignatureChanges = new WeakMap<readonly TimeSignatureChange[], readonly TimeSignatureChange[]>();

function sortTimeSignatureChanges(changes: readonly TimeSignatureChange[]): readonly TimeSignatureChange[] {
    const cached = sortedTimeSignatureChanges.get(changes);
    if (cached) {
        return cached;
    }
    const sorted = [...changes].sort((alpha, beta) => alpha.beat - beta.beat);
    sortedTimeSignatureChanges.set(changes, sorted);
    return sorted;
}

/**
 * Float tolerance for deciding whether a beat sits exactly on a grid line.
 *
 * Bar and beat lengths are `numerator * (4 / denominator)` quarter notes, which
 * is inexact for any denominator that is not a power of two, so a position that
 * is mathematically an exact multiple can compute a hair above or below it.
 * Without the tolerance a bar line resolves one whole bar out.
 */
export const GRID_EPSILON = 1e-9;

/** Position resolution: the ticks one metrical beat holds. */
export const TICKS_PER_BEAT = 480;

export function createTimeSignatureChange(beat: number, numerator: number, denominator: number): TimeSignatureChange {
    return {
        id: `ts-${crypto.randomUUID()}`,
        beat,
        numerator: Math.max(1, Math.min(32, numerator)),
        denominator: Math.max(1, Math.min(32, denominator)),
    };
}

export function getTimeSignatureAtBeat(
    changes: readonly TimeSignatureChange[],
    beat: number,
    defaultNumerator: number,
    defaultDenominator: number
): { numerator: number; denominator: number } {
    if (changes.length === 0) {
        return { numerator: defaultNumerator, denominator: defaultDenominator };
    }

    let last: TimeSignatureChange | undefined;
    for (const change of sortTimeSignatureChanges(changes)) {
        if (change.beat > beat) {
            break;
        }
        last = change;
    }

    if (!last) {
        return { numerator: defaultNumerator, denominator: defaultDenominator };
    }

    return { numerator: last.numerator, denominator: last.denominator };
}

export type TimeSignatureSegment = {
    /**
     * Beat the governing change takes effect on, and the origin this segment's
     * bars and beats are counted from. 0 when no change governs the position yet.
     */
    startBeat: number;
    numerator: number;
    denominator: number;
    /** Beat the next change takes effect on; `Infinity` for the last segment. */
    endBeat: number;
    /** One metrical beat in quarter notes: `4 / denominator`. */
    beatUnit: number;
};

/**
 * The stretch of timeline governed by one time signature, around `position`.
 *
 * Anything walking the meter grid needs the governing change's *beat*, not just
 * its numerator and denominator: bars and beats are counted from where the
 * change lands, so a change opens a bar at its own position and truncates the
 * bar in progress. `endBeat` bounds the walk so the caller can re-resolve there.
 */
export function getTimeSignatureSegmentAtBeat(
    changes: readonly TimeSignatureChange[],
    position: number,
    defaultNumerator: number,
    defaultDenominator: number
): TimeSignatureSegment {
    let governing: TimeSignatureChange | undefined;
    let next: TimeSignatureChange | undefined;

    for (const change of sortTimeSignatureChanges(changes)) {
        // A position landing exactly on a change adopts it, matching
        // `getBarBeatAtPosition`.
        if (change.beat > position) {
            next = change;
            break;
        }
        governing = change;
    }

    const denominator = governing?.denominator ?? defaultDenominator;

    return {
        startBeat: governing?.beat ?? 0,
        numerator: governing?.numerator ?? defaultNumerator,
        denominator,
        endBeat: next?.beat ?? Number.POSITIVE_INFINITY,
        beatUnit: 4 / denominator,
    };
}

function decimalCoordinate(value: number): { coefficient: bigint; exponent: number } {
    const text = value.toExponential();
    const exponentIndex = text.indexOf('e');
    const mantissa = text.slice(0, exponentIndex);
    const decimalIndex = mantissa.indexOf('.');
    const fractionLength = decimalIndex < 0 ? 0 : mantissa.length - decimalIndex - 1;
    const coefficient = mantissa.replace('.', '');
    return { coefficient: BigInt(coefficient), exponent: Number(text.slice(exponentIndex + 1)) - fractionLength };
}

// Canonical decimal coordinates distinguish a nominal seam from an earlier round-trip beat.
function firstExcludedOrdinal(segment: TimeSignatureSegment, beforeBeat: number, toBeat: number): bigint | null {
    if (
        beforeBeat > toBeat + GRID_EPSILON ||
        !Number.isFinite(beforeBeat) ||
        !Number.isSafeInteger(segment.denominator) ||
        segment.denominator <= 0
    ) {
        return null;
    }
    const origin = decimalCoordinate(segment.startBeat);
    const end = decimalCoordinate(beforeBeat);
    const exponent = Math.min(origin.exponent, end.exponent, 0);
    const originInteger = origin.coefficient * 10n ** BigInt(origin.exponent - exponent);
    const endInteger = end.coefficient * 10n ** BigInt(end.exponent - exponent);
    const numerator = (endInteger - originInteger) * BigInt(segment.denominator);
    const denominator = 4n * 10n ** BigInt(-exponent);
    const quotient = numerator / denominator;
    return numerator % denominator > 0n ? quotient + 1n : quotient;
}

function leavesMeterSegment(beat: number, segment: TimeSignatureSegment): boolean {
    return beat >= segment.endBeat || (beat !== segment.startBeat && beat >= segment.endBeat - GRID_EPSILON);
}

function isBeforeMetricalFence(
    beat: number,
    ordinal: number,
    beforeBeat: number,
    excludedOrdinal: bigint | null
): boolean {
    return beat < beforeBeat && (excludedOrdinal === null || ordinal < excludedOrdinal);
}

/**
 * Every metrical beat in `[fromBeat, toBeat]`, in quarter notes, ascending.
 *
 * A metronome clicks the meter's beat, not the quarter note. Stepping whole
 * quarter notes clicks at the wrong rate for every meter whose denominator is
 * not 4 — in 6/8 the pulse is the eighth — and misses bar lines outright
 * whenever a bar is not a whole number of quarters: a 7/8 bar is 3.5 quarters,
 * so an integer grid only ever lands on every second bar line, and the accent
 * with it. 5/8 and 5/16 fail the same way.
 *
 * The grid is measured from the governing change's beat, the same origin
 * `getBarBeatAtPosition` counts from, so every beat returned here is one that
 * function agrees exists. Where a change lands the grid restarts, because the
 * change opens a bar there.
 */
export function getMetricalBeatsBetween(
    changes: readonly TimeSignatureChange[],
    fromBeat: number,
    toBeat: number,
    defaultNumerator: number,
    defaultDenominator: number,
    beforeBeat = Infinity
): number[] {
    const beats: number[] = [];
    if (!Number.isFinite(fromBeat) || !Number.isFinite(toBeat) || toBeat < fromBeat) {
        return beats;
    }
    let segment = getTimeSignatureSegmentAtBeat(changes, fromBeat, defaultNumerator, defaultDenominator);

    if (!hasAdvancingMetricalGrid(segment, fromBeat)) {
        return beats;
    }

    let excludedOrdinal = firstExcludedOrdinal(segment, beforeBeat, toBeat);
    let ordinal = Math.ceil((fromBeat - segment.startBeat) / segment.beatUnit - GRID_EPSILON);
    let beat = segment.startBeat + ordinal * segment.beatUnit;

    while (beat <= toBeat + GRID_EPSILON || segment.endBeat <= toBeat + GRID_EPSILON) {
        // A visible change must be visited even when the outgoing next tick is
        // outside the window. An origin is emitted before a nearby next seam.
        if (leavesMeterSegment(beat, segment)) {
            const boundary = segment.endBeat;
            segment = getTimeSignatureSegmentAtBeat(changes, boundary, defaultNumerator, defaultDenominator);
            if (segment.startBeat !== boundary || !hasAdvancingMetricalGrid(segment, boundary)) {
                break;
            }
            excludedOrdinal = firstExcludedOrdinal(segment, beforeBeat, toBeat);
            ordinal = 0;
            beat = segment.startBeat;
        }
        if (!Number.isFinite(beat) || beat > toBeat + GRID_EPSILON) {
            break;
        }
        if (isBeforeMetricalFence(beat, ordinal, beforeBeat, excludedOrdinal)) {
            beats.push(beat);
        }
        ordinal++;
        const nextBeat = beat + segment.beatUnit;
        if (!Number.isFinite(nextBeat) || nextBeat <= beat) {
            break;
        }
        beat = nextBeat;
    }

    return beats;
}

function hasAdvancingMetricalGrid(segment: TimeSignatureSegment, position: number): boolean {
    return (
        Number.isFinite(segment.startBeat) &&
        Number.isFinite(segment.beatUnit) &&
        segment.beatUnit > 0 &&
        segment.endBeat >= segment.startBeat &&
        segment.endBeat > position
    );
}

export function getBarBeatAtPosition(
    changes: readonly TimeSignatureChange[],
    position: number,
    defaultNumerator: number,
    defaultDenominator: number
): { bar: number; beat: number; tick: number } {
    const sorted = sortTimeSignatureChanges(changes);
    let bar = 1;
    let currentBeat = 0;
    let currentNumerator = defaultNumerator;
    let currentDenominator = defaultDenominator;

    for (const change of sorted) {
        // A position landing exactly on a change beat must adopt the new time
        // signature, so consume the change before breaking (`>` not `>=`).
        if (change.beat > position) {
            break;
        }
        const quarterNotesInSegment = change.beat - currentBeat;
        const quarterNotesPerBar = currentNumerator * (4 / currentDenominator);
        bar += Math.floor(quarterNotesInSegment / quarterNotesPerBar);
        currentBeat = change.beat;
        currentNumerator = change.numerator;
        currentDenominator = change.denominator;
    }

    const beatUnit = 4 / currentDenominator;
    const quarterNotesPerBar = currentNumerator * beatUnit;
    const remainingQuarters = position - currentBeat;
    const metricalBeats = remainingQuarters / beatUnit;
    const nearestBeat = Math.round(metricalBeats);
    // Normalize the active grid only: a prior segment's partial bar and the
    // exact point a meter change takes effect on must keep their meaning.
    if (remainingQuarters >= 0 && Math.abs(metricalBeats - nearestBeat) <= GRID_EPSILON) {
        return {
            bar: bar + Math.floor(nearestBeat / currentNumerator),
            beat: (nearestBeat % currentNumerator) + 1,
            tick: 0,
        };
    }
    bar += Math.floor(remainingQuarters / quarterNotesPerBar);
    const quartersIntoBar = remainingQuarters % quarterNotesPerBar;
    const beatInBar = Math.floor(quartersIntoBar / beatUnit) + 1;
    const quartersIntoBeat = quartersIntoBar % beatUnit;
    const tick = Math.floor((quartersIntoBeat / beatUnit) * TICKS_PER_BEAT);

    return { bar, beat: beatInBar, tick };
}

/**
 * The beat a 1-based bar opens on: the exact inverse of {@link getBarBeatAtPosition} at bar
 * starts, or `null` for a bar number that names no bar or a map whose meter has no length.
 *
 * Bars are numbered the way that function counts them, by whole bars elapsed in each meter
 * segment. A change landing mid-bar therefore does not mint a bar number of its own: the bar it
 * cuts short and the bar it opens read as the same number, and that number opens on the
 * shortened piece, where it is first read. The bar after a range's last bar is found the same
 * way, so a range of whole bars ends exactly where the next bar number begins.
 */
export function getBarStartBeat(
    changes: readonly TimeSignatureChange[],
    bar: number,
    defaultNumerator: number,
    defaultDenominator: number
): number | null {
    if (!Number.isInteger(bar) || bar < 1) {
        return null;
    }
    let segmentBar = 1;
    let segmentStart = 0;
    let numerator = defaultNumerator;
    let denominator = defaultDenominator;

    for (const change of sortTimeSignatureChanges(changes)) {
        const barLength = numerator * (4 / denominator);
        if (!Number.isFinite(barLength) || barLength <= 0) {
            return null;
        }
        const barsIntoSegment = bar - segmentBar;
        const barsBeforeChange = (change.beat - segmentStart) / barLength;
        if (barsIntoSegment < barsBeforeChange) {
            return segmentStart + barsIntoSegment * barLength;
        }
        segmentBar += Math.floor(barsBeforeChange);
        segmentStart = change.beat;
        numerator = change.numerator;
        denominator = change.denominator;
    }

    const barLength = numerator * (4 / denominator);
    if (!Number.isFinite(barLength) || barLength <= 0) {
        return null;
    }
    return segmentStart + (bar - segmentBar) * barLength;
}

/**
 * The bar a beat falls in and whether the beat is that bar's own bar line. A bar line is read with
 * the grid tolerance against {@link getBarStartBeat}, so a change that cuts a bar short, which
 * reads as the same bar number as the bar it cuts, is not a bar line of its own.
 */
export function getBarAtBeat(
    changes: readonly TimeSignatureChange[],
    beat: number,
    defaultNumerator: number,
    defaultDenominator: number
): { bar: number; opensBar: boolean } {
    const { bar } = getBarBeatAtPosition(changes, beat, defaultNumerator, defaultDenominator);
    const barStart = getBarStartBeat(changes, bar, defaultNumerator, defaultDenominator);
    return { bar, opensBar: barStart !== null && Math.abs(barStart - beat) <= GRID_EPSILON };
}

export type TimelineBar = {
    /** Timeline position of the bar's first beat, in quarter notes. May be negative. */
    startBeat: number;
    numerator: number;
    denominator: number;
};

/**
 * The `barCount` bars immediately preceding `beat`, oldest first.
 *
 * Count-in and pre-roll both lead *into* a point on the timeline, so the meter
 * that sizes them is the one governing the bars they occupy — not the one at the
 * point they lead into, and not the transport's flat numerator. The walk runs
 * backwards and reads the map once per bar, because each bar's length decides
 * where the previous one starts.
 *
 * A bar ending exactly on a time-signature change belongs to the *outgoing*
 * meter: the change starts a new bar at its own beat (the same rule
 * `getBarBeatAtPosition` applies going forwards), so the lookup below takes the
 * last change strictly before the bar's end.
 *
 * Every start returned lands on the forward grid — walking back from a position
 * and walking forward from the origin agree about where bars begin. Subtracting
 * a bar length per step does not give that, because a change need not fall on a
 * bar line: nothing snaps one, and moving or deleting a range can leave one
 * mid-bar. With 4/4 from the origin and 3/4 at beat 5, the forward grid opens
 * bars at 0, 4, 5, 8; plain subtraction from 11 yields 8, 5, then 1, opening the
 * pre-roll three quarter notes early. So each step lands on the last grid line
 * strictly below the bar's end instead.
 *
 * A bar truncated by a mid-bar change is therefore shorter than the meter
 * reported alongside it — that meter is the one governing the bar, not a
 * statement of its length. Callers needing the length take it from the next
 * start, or from `beat` for the last bar.
 *
 * Bars before the timeline origin have negative start beats. That is the correct
 * answer, not an error: counting in to beat 0 has to happen somewhere, and the
 * tempo map extends its first change backwards.
 */
export function getPrecedingBars(
    changes: readonly TimeSignatureChange[],
    beat: number,
    barCount: number,
    defaultNumerator: number,
    defaultDenominator: number
): TimelineBar[] {
    const sorted = sortTimeSignatureChanges(changes);
    const bars: TimelineBar[] = [];
    let endBeat = beat;

    for (let index = 0; index < barCount; index++) {
        let governing: TimeSignatureChange | undefined;
        for (const change of sorted) {
            if (change.beat >= endBeat) {
                break;
            }
            governing = change;
        }
        const numerator = governing?.numerator ?? defaultNumerator;
        const denominator = governing?.denominator ?? defaultDenominator;
        const barLength = numerator * (4 / denominator);
        const segmentStart = governing?.beat ?? 0;
        const barsBack = Math.ceil((endBeat - segmentStart) / barLength - GRID_EPSILON) - 1;
        const startBeat =
            governing === undefined
                ? // No change governs yet, so the default meter's grid runs from
                  // the origin and extends backwards past it.
                  barsBack * barLength
                : // Within a segment the grid starts at the change, so a bar can
                  // never open before it: `barsBack` only goes negative when a
                  // change sits a float hair below `endBeat`.
                  segmentStart + Math.max(0, barsBack) * barLength;
        bars.push({ startBeat, numerator, denominator });
        endBeat = startBeat;
    }

    return bars.reverse();
}
