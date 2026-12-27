export type TempoChange = {
    id: string;
    beat: number;
    tempo: number;
    curve: 'instant' | 'linear';
};

export type TempoRange = {
    fromBeat: number;
    toBeat: number;
};

/**
 * Tempo range a stored *tempo-map change* must fall in.
 *
 * Deliberately its own name and not Transport's `MIN_TEMPO`/`MAX_TEMPO`, because
 * the two ranges are genuinely different: the transport's base tempo is capped
 * at 300, a tempo-map change at 999. They already disagree, so collapsing them
 * would be wrong.
 *
 * Both bounds are exported for use inside Transport: the tempo field edits a
 * tempo-map change in place whenever a map governs the playhead, so the field's
 * own clamp has to be this range and not Transport's — clamping a stored 400 BPM
 * change to 300 on the first pixel of a drag destroys it.
 *
 * The minimum is additionally one of the two floors the
 * unknown-frozen-tail derivation has to clear — a project's slowest legal tempo
 * is the slowest either validator will accept, and that derivation used to be
 * checked against Transport's copy alone. `frozenTailAnchor.spec.ts` pins it
 * against both. That cross-check is the point: a value duplicated across a
 * boundary with no test spanning it is invisible precisely while the copies
 * agree.
 */
export const MIN_TEMPO_MAP_TEMPO = 20;
export const MAX_TEMPO_MAP_TEMPO = 999;

/**
 * Two beats closer together than this are the same beat. Every tempo- and
 * meter-change "replace or insert at this beat?" decision compares through
 * this epsilon so adding, updating, and removing a change at one beat all
 * agree on what "at this beat" means.
 */
export const BEAT_EPSILON = 1e-6;

/**
 * Beat-ordered view of a change list, keyed by the list's own identity.
 *
 * Every query below needs the changes in beat order, and the scheduler asks for
 * several conversions per scheduled event per tick — `beatToSamples` alone runs
 * three times for every MIDI note. Sorting inside each call put a copy plus a
 * comparison sort on that path for a list that does not change between calls.
 *
 * Identity is a sound key because the tempo map is only ever written by
 * replacement: `tempoMapStore.set` takes a freshly built array, and the store's
 * sanitizer either returns the same object or builds a new one. Nothing mutates
 * a change list in place, so a list that is identical is also unchanged. The
 * returned array is shared and must be treated as read-only.
 */
const sortedTempoChanges = new WeakMap<readonly TempoChange[], readonly TempoChange[]>();

/**
 * Sorted lists whose beats never decrease and include no NaN.
 *
 * Every lookup below is defined as a front-to-back scan that stops at the first
 * change past a beat. On such a list the scan's stopping test is false for a
 * prefix and true for the rest, so a binary search stops on the same change.
 * A NaN comparison (a NaN beat, or two equal infinities whose difference is
 * NaN) can leave the comparator sort out of order, so a list it touches keeps
 * the scans.
 */
const searchableSortedLists = new WeakSet<readonly TempoChange[]>();

function sortTempoChanges(changes: readonly TempoChange[]): readonly TempoChange[] {
    const cached = sortedTempoChanges.get(changes);
    if (cached) {
        return cached;
    }
    const sorted = [...changes].sort((alpha, beta) => alpha.beat - beta.beat);
    sortedTempoChanges.set(changes, sorted);
    if (
        sorted.every(
            (change, index) => !Number.isNaN(change.beat) && (index === 0 || sorted[index - 1]!.beat <= change.beat)
        )
    ) {
        searchableSortedLists.add(sorted);
    }
    return sorted;
}

/** The index the scan "stop at the first change whose beat is not `<= beat`" stops at. */
function indexPastChangesAtOrBefore(sortedChanges: readonly TempoChange[], beat: number): number {
    let low = 0;
    let high = sortedChanges.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (sortedChanges[middle]!.beat <= beat) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/**
 * Which change supplies the tempo at a beat, and how.
 *
 * `getTempoAtBeatFromSorted` and `getGoverningTempoChange` are both built on the
 * single scan below so they can never disagree — the review found them agreeing
 * on `change` but not on the reported quantity, and disagreeing outright for a
 * non-finite beat.
 */
type SortedGoverningTempo = {
    /** The event whose `tempo` field an edit at this beat has to rewrite. */
    change: TempoChange;
    /** The following event, present only when the tempo is being ramped toward it. */
    rampTarget: TempoChange | undefined;
};

function getGoverningTempoFromSorted(
    sortedChanges: readonly TempoChange[],
    beat: number
): SortedGoverningTempo | undefined {
    if (sortedChanges.length === 0) {
        return undefined;
    }

    let previous: TempoChange | undefined;
    let next: TempoChange | undefined;
    if (searchableSortedLists.has(sortedChanges)) {
        const index = indexPastChangesAtOrBefore(sortedChanges, beat);
        previous = index > 0 ? sortedChanges[index - 1] : undefined;
        next = sortedChanges[index];
    } else {
        ({ previous, next } = scanGoverningNeighbours(sortedChanges, beat));
    }

    if (!previous) {
        return { change: sortedChanges[0]!, rampTarget: undefined };
    }
    // `beat === previous.beat` is the ramp's own start point. The interpolation
    // factor there is 0, so `getTempoAtBeat` returns `previous.tempo` exactly —
    // the readout *is* that event's value and a write to it is well defined.
    // Reporting a ramp target there made a map whose first change sits at beat 0
    // with `curve: 'linear'` read-only at the default playhead position, and a
    // map of all-`linear` changes read-only everywhere but after the last one.
    if (!next || previous.curve === 'instant' || beat === previous.beat) {
        return { change: previous, rampTarget: undefined };
    }
    return { change: previous, rampTarget: next };
}

function scanGoverningNeighbours(
    sortedChanges: readonly TempoChange[],
    beat: number
): { previous: TempoChange | undefined; next: TempoChange | undefined } {
    let previous: TempoChange | undefined;
    let next: TempoChange | undefined;
    for (const change of sortedChanges) {
        // A non-finite beat fails this comparison for every change, so `previous`
        // stays undefined and the first change governs — the same answer the
        // reported tempo gives. Scanning for "the last change at or before the
        // beat" instead would silently pick the *last* change.
        if (change.beat <= beat) {
            previous = change;
        } else {
            next = change;
            break;
        }
    }
    return { previous, next };
}

function getTempoAtBeatFromSorted(changes: readonly TempoChange[], beat: number, defaultTempo: number): number {
    const governing = getGoverningTempoFromSorted(changes, beat);
    if (!governing) {
        return defaultTempo;
    }
    if (!governing.rampTarget) {
        return governing.change.tempo;
    }

    const time = (beat - governing.change.beat) / (governing.rampTarget.beat - governing.change.beat);
    return governing.change.tempo + (governing.rampTarget.tempo - governing.change.tempo) * time;
}

/**
 * The change in force at the start of a segment and the first change after it.
 *
 * Several changes may share one beat: the first is where the preceding ramp
 * arrives, the last governs from that beat on. A segment that ends on such a
 * beat therefore ends at the first one's tempo, which only the ramp target —
 * not the governing change at the end beat — reports.
 */
function getSegmentRamp(
    changes: readonly TempoChange[],
    segmentStart: number
): { active: TempoChange | undefined; target: TempoChange | undefined } {
    if (searchableSortedLists.has(changes)) {
        // The scan below runs off the end for a NaN start, where this stops at
        // the first change; the segment's length is NaN then, and so are its
        // seconds whichever ramp it is given.
        const index = indexPastChangesAtOrBefore(changes, segmentStart);
        return { active: index > 0 ? changes[index - 1] : undefined, target: changes[index] };
    }
    let active: TempoChange | undefined;
    for (const change of changes) {
        if (change.beat > segmentStart) {
            return { active, target: change };
        }
        active = change;
    }
    return { active, target: undefined };
}

export function createTempoChange(beat: number, tempo: number, curve: TempoChange['curve'] = 'instant'): TempoChange {
    return {
        id: `tempo-${crypto.randomUUID()}`,
        beat,
        tempo: Math.max(MIN_TEMPO_MAP_TEMPO, Math.min(MAX_TEMPO_MAP_TEMPO, tempo)),
        curve,
    };
}

export function getTempoAtBeat(changes: readonly TempoChange[], beat: number, defaultTempo: number): number {
    return getTempoAtBeatFromSorted(sortTempoChanges(changes), beat, defaultTempo);
}

export type GoverningTempo = {
    /** The event a transport-tempo edit at this beat has to rewrite. */
    change: TempoChange;
    /**
     * True when `getTempoAtBeat` reports an interpolated value here rather than
     * `change.tempo` itself — a `linear` change with a later change to ramp
     * toward. On such a segment the tempo in force is not any event's `tempo`,
     * so no single BPM written to one event can produce it: assigning the typed
     * value to `change.tempo` moves the readout somewhere else again. Callers
     * must refuse the write instead of silently editing the ramp's start point.
     */
    interpolated: boolean;
};

/**
 * The tempo change that supplies the tempo `getTempoAtBeat` reports at `beat`,
 * together with whether that reported tempo is the change's own value.
 *
 * Shares `getGoverningTempoFromSorted` with `getTempoAtBeat`, so the two can
 * only ever name the same change — including the fallback to the first change
 * when the beat precedes every change or is non-finite. `defaultTempo` is
 * consulted only for an empty map, so with any non-empty map some change always
 * governs; `undefined` therefore means "no map at all", the one case where the
 * transport's base tempo is still the governing value.
 */
export function getGoverningTempoChange(changes: readonly TempoChange[], beat: number): GoverningTempo | undefined {
    const governing = getGoverningTempoFromSorted(sortTempoChanges(changes), beat);
    if (!governing) {
        return undefined;
    }
    return { change: governing.change, interpolated: governing.rampTarget !== undefined };
}

function secondsAcrossSortedTempoRange(
    sortedChanges: readonly TempoChange[],
    fromBeat: number,
    toBeat: number,
    defaultTempo: number
): number {
    if (fromBeat === toBeat) {
        return 0;
    }
    if (toBeat < fromBeat) {
        return -secondsAcrossSortedTempoRange(sortedChanges, toBeat, fromBeat, defaultTempo);
    }
    if (Object.is(fromBeat, 0)) {
        const table = getIntegrationFromZero(sortedChanges);
        if (table) {
            return secondsFromZero(table, toBeat);
        }
    }

    const boundaries = [fromBeat];
    for (const change of sortedChanges) {
        if (change.beat > fromBeat && change.beat < toBeat && change.beat !== boundaries.at(-1)) {
            boundaries.push(change.beat);
        }
    }
    boundaries.push(toBeat);
    let clock = START_OF_INTEGRATION;
    for (let index = 0; index < boundaries.length - 1; index++) {
        const segmentStart = boundaries[index]!;
        const segment = getSegmentShape(sortedChanges, segmentStart, defaultTempo);
        clock = advanceClock(clock, segmentSecondsOf(segment, segmentStart, boundaries[index + 1]!));
    }
    return clock.seconds;
}

/** The tempo a segment starts at and the ramp it lies on, as the integrator reads them. */
type SegmentShape = {
    startTempo: number;
    active: TempoChange | undefined;
    target: TempoChange | undefined;
};

function getSegmentShape(
    sortedChanges: readonly TempoChange[],
    segmentStart: number,
    defaultTempo: number
): SegmentShape {
    const { active, target } = getSegmentRamp(sortedChanges, segmentStart);
    return { startTempo: getTempoAtBeatFromSorted(sortedChanges, segmentStart, defaultTempo), active, target };
}

function segmentSecondsOf(
    { startTempo, active, target }: SegmentShape,
    segmentStart: number,
    segmentEnd: number
): number {
    if (!active || active.curve === 'instant' || !target) {
        return (segmentEnd - segmentStart) * (60 / startTempo);
    }
    const rampProgress = (segmentEnd - active.beat) / (target.beat - active.beat);
    const endTempo = active.tempo + (target.tempo - active.tempo) * rampProgress;
    const tempoDelta = endTempo - startTempo;
    if (tempoDelta === 0) {
        return (segmentEnd - segmentStart) * (60 / startTempo);
    }
    const relativeTempoDelta = tempoDelta / startTempo;
    return (((segmentEnd - segmentStart) * 60) / startTempo) * (Math.log1p(relativeTempoDelta) / relativeTempoDelta);
}

/** The integrator's running sum and the rounding error it carries into the next segment. */
type IntegrationClock = {
    seconds: number;
    compensation: number;
};

const START_OF_INTEGRATION: IntegrationClock = { seconds: 0, compensation: 0 };

function advanceClock({ seconds, compensation }: IntegrationClock, segmentSeconds: number): IntegrationClock {
    // Keep the low-order contribution of short tempo segments in the shared clock.
    const adjustedSeconds = segmentSeconds - compensation;
    const nextSeconds = seconds + adjustedSeconds;
    return {
        seconds: nextSeconds,
        compensation: Number.isFinite(nextSeconds) ? nextSeconds - seconds - adjustedSeconds : 0,
    };
}

/**
 * The integration from beat 0, stopped at every change beat after it.
 *
 * Offline rendering converts beats to time dozens of times per automation sample,
 * and each conversion used to integrate from 0 through every segment before the
 * beat.
 * Integrating from 0 to any `toBeat` visits the same leading boundaries — the
 * distinct change beats above 0 and below `toBeat` — and a segment's arithmetic
 * reads only its own two boundaries, so the clock arriving at a boundary is the
 * same whatever `toBeat` is. Recording that clock and the shape of the segment
 * leaving each boundary, then running only the last segment per query, therefore
 * returns the very bits the full walk returns. `secondsBetweenBeats(a, b)` is
 * not `seconds(b) − seconds(a)`: that subtraction rounds differently, which is
 * why only the walk from 0 is tabled.
 */
type IntegrationFromZero = {
    /** `0`, then each distinct change beat above it, ascending. */
    boundaries: readonly number[];
    clocks: readonly IntegrationClock[];
    segments: readonly SegmentShape[];
    invertible: boolean;
};

const integrationsFromZero = new WeakMap<readonly TempoChange[], IntegrationFromZero>();

function isPositiveFinite(value: number): boolean {
    return Number.isFinite(value) && value > 0;
}

function isFlatSegment({ active, target }: SegmentShape): boolean {
    return !active || active.curve === 'instant' || !target || target.tempo === active.tempo;
}

function isTableInvertible(clocks: readonly IntegrationClock[], segments: readonly SegmentShape[]): boolean {
    return (
        clocks.every((clock) => Number.isFinite(clock.seconds)) &&
        segments.every(
            (segment) =>
                isPositiveFinite(segment.startTempo) &&
                (isFlatSegment(segment) ||
                    (segment.active !== undefined &&
                        segment.target !== undefined &&
                        Number.isFinite(segment.active.beat) &&
                        Number.isFinite(segment.target.beat) &&
                        isPositiveFinite(segment.active.tempo) &&
                        isPositiveFinite(segment.target.tempo)))
        )
    );
}

/**
 * Only a non-empty searchable list has a table. A non-empty list always has a
 * governing change, so the default tempo is never read and the table holds for
 * every default; an empty map has no boundary to table.
 */
function getIntegrationFromZero(sortedChanges: readonly TempoChange[]): IntegrationFromZero | undefined {
    if (sortedChanges.length === 0 || !searchableSortedLists.has(sortedChanges)) {
        return undefined;
    }
    const cached = integrationsFromZero.get(sortedChanges);
    if (cached) {
        return cached;
    }
    const table = buildIntegrationFromZero(sortedChanges);
    integrationsFromZero.set(sortedChanges, table);
    return table;
}

function buildIntegrationFromZero(sortedChanges: readonly TempoChange[]): IntegrationFromZero {
    const boundaries = [0];
    for (const change of sortedChanges) {
        if (change.beat > 0 && change.beat !== boundaries.at(-1)) {
            boundaries.push(change.beat);
        }
    }
    const unreadDefaultTempo = Number.NaN;
    const segments = boundaries.map((boundary) => getSegmentShape(sortedChanges, boundary, unreadDefaultTempo));
    const clocks = [START_OF_INTEGRATION];
    for (let index = 1; index < boundaries.length; index++) {
        clocks.push(
            advanceClock(
                clocks[index - 1]!,
                segmentSecondsOf(segments[index - 1]!, boundaries[index - 1]!, boundaries[index]!)
            )
        );
    }
    return { boundaries, clocks, segments, invertible: isTableInvertible(clocks, segments) };
}

function secondsFromZero({ boundaries, clocks, segments }: IntegrationFromZero, toBeat: number): number {
    // The last boundary strictly below `toBeat`; beat 0 itself always opens the walk.
    let low = 1;
    let high = boundaries.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (boundaries[middle]! < toBeat) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    const index = low - 1;
    return advanceClock(clocks[index]!, segmentSecondsOf(segments[index]!, boundaries[index]!, toBeat)).seconds;
}

/**
 * Wall-clock seconds the transport spends travelling from `fromBeat` to
 * `toBeat`, integrating every tempo change and ramp in between.
 *
 * This is the only correct beat → time conversion for anything the scheduler
 * places on the timeline. A flat `secondsPerBeat = 60 / tempo` is right only
 * while the window contains no tempo change; with one inside it, the reading is
 * wrong by the whole area between the two tempo curves, and the affected voices
 * drift against every path that does integrate the map. Negative spans are
 * supported (the result is negative), so a caller may pass the playhead as
 * `fromBeat` and a beat behind it as `toBeat`.
 */
export function secondsBetweenBeats(
    changes: readonly TempoChange[],
    fromBeat: number,
    toBeat: number,
    defaultTempo: number
): number {
    return secondsAcrossSortedTempoRange(sortTempoChanges(changes), fromBeat, toBeat, defaultTempo);
}

/**
 * The beat the tempo map assigns `elapsedSeconds` after `anchorBeat`.
 *
 * Inverts `secondsBetweenBeats` — the map's own exact integrator — around the
 * anchor by bracketed bisection, the same inversion `samplesToBeat` performs
 * from beat 0 for recording. The scheduler advances its position through this
 * instead of charging each tick at the tick-start tempo (#4658): a tick that
 * crosses a tempo change moves the position the map's exact integrated
 * distance, so no per-tick error accumulates and `accumulatedPosition` equals
 * the map's beat at the current audio time at every tick. A flat map
 * degenerates to `anchorBeat + elapsedSeconds * beatsPerSecond`.
 */
export function beatAtSecondsFromAnchor(
    changes: readonly TempoChange[],
    anchorBeat: number,
    elapsedSeconds: number,
    defaultTempo: number
): number {
    if (elapsedSeconds === 0) {
        return anchorBeat;
    }

    // Every legal tempo is positive, so the integrated span is strictly
    // monotone in the target beat and bisection is exact. Negative elapsed —
    // reachable when a scheduled loop seam has not arrived yet — travels the
    // same way backwards; `secondsBetweenBeats` supports negative spans.
    const travelsForward = elapsedSeconds > 0;
    let lowerBeat = travelsForward ? anchorBeat : anchorBeat - 1;
    let upperBeat = travelsForward ? anchorBeat + 1 : anchorBeat;
    if (travelsForward) {
        while (secondsBetweenBeats(changes, anchorBeat, upperBeat, defaultTempo) < elapsedSeconds) {
            upperBeat = anchorBeat + (upperBeat - anchorBeat) * 2;
        }
    } else {
        while (secondsBetweenBeats(changes, anchorBeat, lowerBeat, defaultTempo) > elapsedSeconds) {
            lowerBeat = anchorBeat - (anchorBeat - lowerBeat) * 2;
        }
    }

    for (let iteration = 0; iteration < 64; iteration++) {
        const midpoint = (lowerBeat + upperBeat) / 2;
        const midpointSeconds = secondsBetweenBeats(changes, anchorBeat, midpoint, defaultTempo);
        if (midpointSeconds < elapsedSeconds) {
            lowerBeat = midpoint;
        } else {
            upperBeat = midpoint;
        }
    }
    return (lowerBeat + upperBeat) / 2;
}

export function beatToSamples(
    changes: readonly TempoChange[],
    beat: number,
    defaultTempo: number,
    sampleRate: number
): number {
    const sortedChanges = sortTempoChanges(changes);
    return Math.round(secondsAcrossSortedTempoRange(sortedChanges, 0, beat, defaultTempo) * sampleRate);
}

function findLastBoundaryAtOrBeforeSeconds(clocks: readonly IntegrationClock[], targetSeconds: number): number {
    let low = 1;
    let high = clocks.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        const clock = clocks[middle];
        if (clock !== undefined && clock.seconds <= targetSeconds) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

function findSnappedBoundaryBeat(
    table: IntegrationFromZero,
    segIndex: number,
    targetSeconds: number,
    zeroBeat: number | undefined
): number | undefined {
    if (zeroBeat !== undefined && Math.abs(targetSeconds) < 1e-12) {
        return zeroBeat;
    }
    const segClock = segIndex > 0 ? table.clocks[segIndex] : undefined;
    if (segClock !== undefined && Math.abs(segClock.seconds - targetSeconds) < 1e-12) {
        let earliest = segIndex;
        while (earliest > 1 && Math.abs((table.clocks[earliest - 1]?.seconds ?? Number.NaN) - targetSeconds) < 1e-12) {
            earliest--;
        }
        return table.boundaries[earliest];
    }
    const nextClock = table.clocks[segIndex + 1];
    if (nextClock !== undefined && Math.abs(nextClock.seconds - targetSeconds) < 1e-12) {
        return table.boundaries[segIndex + 1];
    }
    return undefined;
}

function bisectRampSegment(
    segment: SegmentShape,
    baseClock: IntegrationClock,
    range: readonly [number, number],
    targetSeconds: number
): number {
    const [baseBeat, nextBeat] = range;
    function secondsAt(beat: number): number {
        return advanceClock(baseClock, segmentSecondsOf(segment, baseBeat, beat)).seconds;
    }
    let lowerBeat = baseBeat;
    let upperBeat = Math.min(nextBeat, baseBeat + 1);
    let step = 1;
    while (upperBeat < nextBeat && secondsAt(upperBeat) < targetSeconds) {
        lowerBeat = upperBeat;
        while (Number.isFinite(step) && baseBeat + step <= upperBeat && baseBeat + step < nextBeat) {
            step *= 2;
        }
        upperBeat = Number.isFinite(baseBeat + step) ? Math.min(nextBeat, baseBeat + step) : nextBeat;
    }
    for (let iteration = 0; iteration < 64; iteration++) {
        const midpoint = lowerBeat + (upperBeat - lowerBeat) / 2;
        if (midpoint === lowerBeat || midpoint === upperBeat) {
            const lowerErr = Math.abs(secondsAt(lowerBeat) - targetSeconds);
            const upperErr = Math.abs(secondsAt(upperBeat) - targetSeconds);
            return upperErr <= lowerErr ? upperBeat : lowerBeat;
        }
        if (secondsAt(midpoint) < targetSeconds) {
            lowerBeat = midpoint;
        } else {
            upperBeat = midpoint;
        }
    }
    return lowerBeat + (upperBeat - lowerBeat) / 2;
}

function invertFromZeroTable(
    table: IntegrationFromZero,
    zeroBeat: number | undefined,
    targetSeconds: number
): number | undefined {
    const low = findLastBoundaryAtOrBeforeSeconds(table.clocks, targetSeconds);
    const segIndex = low - 1;
    const snapped = findSnappedBoundaryBeat(table, segIndex, targetSeconds, zeroBeat);
    if (snapped !== undefined) {
        return snapped;
    }
    const segment = table.segments[segIndex];
    const baseClock = table.clocks[segIndex];
    const baseBeat = table.boundaries[segIndex];
    if (segment === undefined || baseClock === undefined || baseBeat === undefined) {
        return undefined;
    }
    if (isFlatSegment(segment)) {
        return baseBeat + (targetSeconds - baseClock.seconds + baseClock.compensation) / (60 / segment.startTempo);
    }
    const nextBeat = table.boundaries[low];
    if (nextBeat === undefined) {
        return undefined;
    }
    return bisectRampSegment(segment, baseClock, [baseBeat, nextBeat], targetSeconds);
}

function invertNegativeBeforeFirstChange(firstChange: TempoChange, targetSeconds: number): number | undefined {
    if (!isPositiveFinite(firstChange.tempo)) {
        return undefined;
    }
    if (firstChange.beat === 0 && Math.abs(targetSeconds) < 1e-12) {
        return firstChange.beat;
    }
    if (firstChange.beat === 0 || Math.abs(targetSeconds) >= 1e-12) {
        return targetSeconds / (60 / firstChange.tempo);
    }
    return undefined;
}

function tryInvertSortedChanges(sortedChanges: readonly TempoChange[], targetSeconds: number): number | undefined {
    const firstChange = sortedChanges[0];
    if (!searchableSortedLists.has(sortedChanges) || firstChange === undefined || firstChange.beat < 0) {
        return undefined;
    }
    if (targetSeconds < 0) {
        return invertNegativeBeforeFirstChange(firstChange, targetSeconds);
    }
    const table = getIntegrationFromZero(sortedChanges);
    if (!table?.invertible) {
        return undefined;
    }
    return invertFromZeroTable(table, firstChange.beat === 0 ? firstChange.beat : undefined, targetSeconds);
}

function hasOnlyPositiveFiniteTempos(sortedChanges: readonly TempoChange[], defaultTempo: number): boolean {
    if (sortedChanges.length === 0) {
        return isPositiveFinite(defaultTempo);
    }
    // A non-empty map never reads `defaultTempo`; every segment's start tempo
    // comes from a change or is interpolated between two positive tempos.
    return sortedChanges.every((change) => isPositiveFinite(change.tempo));
}

function bisectSamplesToBeat(
    sortedChanges: readonly TempoChange[],
    targetSeconds: number,
    defaultTempo: number
): number {
    for (const change of sortedChanges) {
        if (
            Math.abs(secondsAcrossSortedTempoRange(sortedChanges, 0, change.beat, defaultTempo) - targetSeconds) < 1e-12
        ) {
            return change.beat;
        }
    }

    // Bisection assumes seconds grow strictly with beat. A non-positive or
    // non-finite tempo breaks that monotonicity and would spin the bracketing
    // loop forever; report an undefined position as NaN instead.
    if (!hasOnlyPositiveFiniteTempos(sortedChanges, defaultTempo)) {
        return Number.NaN;
    }

    let lowerBeat = targetSeconds < 0 ? -1 : 0;
    let upperBeat = targetSeconds < 0 ? 0 : 1;
    if (targetSeconds < 0) {
        while (secondsAcrossSortedTempoRange(sortedChanges, 0, lowerBeat, defaultTempo) > targetSeconds) {
            lowerBeat *= 2;
        }
    } else {
        while (secondsAcrossSortedTempoRange(sortedChanges, 0, upperBeat, defaultTempo) < targetSeconds) {
            upperBeat *= 2;
        }
    }

    for (let iteration = 0; iteration < 64; iteration++) {
        const midpoint = lowerBeat + (upperBeat - lowerBeat) / 2;
        const midpointSeconds = secondsAcrossSortedTempoRange(sortedChanges, 0, midpoint, defaultTempo);
        if (midpointSeconds < targetSeconds) {
            lowerBeat = midpoint;
        } else {
            upperBeat = midpoint;
        }
    }
    return lowerBeat + (upperBeat - lowerBeat) / 2;
}

export function samplesToBeat(
    changes: readonly TempoChange[],
    samples: number,
    defaultTempo: number,
    sampleRate: number
): number {
    if (samples === 0) {
        return 0;
    }
    const targetSeconds = samples / sampleRate;
    if (!Number.isFinite(targetSeconds)) {
        return targetSeconds;
    }
    const sortedChanges = sortTempoChanges(changes);
    if (sortedChanges.length === 0 && isPositiveFinite(defaultTempo)) {
        return targetSeconds / (60 / defaultTempo);
    }
    return (
        tryInvertSortedChanges(sortedChanges, targetSeconds) ??
        bisectSamplesToBeat(sortedChanges, targetSeconds, defaultTempo)
    );
}

export function splitRangeAtTempoChanges(
    changes: readonly TempoChange[],
    fromBeat: number,
    toBeat: number
): TempoRange[] {
    if (toBeat <= fromBeat) {
        return [];
    }
    const boundaries = [
        fromBeat,
        ...sortTempoChanges(changes)
            .map((change) => change.beat)
            .filter((beat, index, beats) => beat > fromBeat && beat < toBeat && beat !== beats[index - 1]),
        toBeat,
    ];
    return boundaries.slice(0, -1).map((segmentStart, index) => ({
        fromBeat: segmentStart,
        toBeat: boundaries[index + 1]!,
    }));
}

/** Flat tempo spans over a half-open range, or null when any part is ramping. */
export function getFlatTempoSpans(
    changes: readonly TempoChange[],
    fromBeat: number,
    toBeat: number,
    options: { defaultTempo: number; maxSpans: number }
): { fromBeat: number; toBeat: number; tempo: number }[] | null {
    const sorted = sortTempoChanges(changes);
    const spans: { fromBeat: number; toBeat: number; tempo: number }[] = [];
    let start = fromBeat;
    for (const change of sorted) {
        if (change.beat <= start || change.beat >= toBeat) {
            continue;
        }
        if (!appendFlatSpan(spans, sorted, { fromBeat: start, toBeat: change.beat }, options)) {
            return null;
        }
        start = change.beat;
    }
    if (!appendFlatSpan(spans, sorted, { fromBeat: start, toBeat }, options)) {
        return null;
    }
    return spans;
}

function appendFlatSpan(
    spans: { fromBeat: number; toBeat: number; tempo: number }[],
    sorted: readonly TempoChange[],
    range: { fromBeat: number; toBeat: number },
    { defaultTempo, maxSpans }: { defaultTempo: number; maxSpans: number }
): boolean {
    const { fromBeat, toBeat } = range;
    const { startTempo, active, target } = getSegmentShape(sorted, fromBeat, defaultTempo);
    if (active?.curve === 'linear' && target && target.tempo !== active.tempo) {
        return false;
    }
    const previous = spans.at(-1);
    if (previous && previous.tempo === startTempo) {
        previous.toBeat = toBeat;
    } else {
        spans.push({ fromBeat, toBeat, tempo: startTempo });
    }
    return spans.length <= maxSpans;
}

/** Return the one BPM governing the entire half-open range, when it is flat. */
export function getConstantTempoInRange(
    changes: readonly TempoChange[],
    fromBeat: number,
    toBeat: number,
    defaultTempo: number
): number | null {
    if (!Number.isFinite(fromBeat) || !Number.isFinite(toBeat) || fromBeat >= toBeat) {
        return null;
    }
    const sorted = sortTempoChanges(changes);
    const tempo = getTempoAtBeatFromSorted(sorted, fromBeat, defaultTempo);
    for (const range of splitRangeAtTempoChanges(changes, fromBeat, toBeat)) {
        const { startTempo, active, target } = getSegmentShape(sorted, range.fromBeat, defaultTempo);
        if (startTempo !== tempo || (active?.curve === 'linear' && target && target.tempo !== active.tempo)) {
            return null;
        }
    }
    return tempo;
}
