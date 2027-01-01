type MeterChange = {
    beat: number;
    numerator: number;
    denominator: number;
};

type ConstantMeterQuery = {
    changes: readonly MeterChange[];
    fromBeat: number;
    toBeat: number;
    defaultNumerator: number;
    defaultDenominator: number;
};

const GRID_EPSILON = 1e-9;

function isPositiveMeter(numerator: number, denominator: number): boolean {
    return Number.isFinite(numerator) && numerator > 0 && Number.isFinite(denominator) && denominator > 0;
}

function collapseDuplicateBeats(changes: readonly MeterChange[]): MeterChange[] {
    const sorted = [...changes].sort((a, b) => a.beat - b.beat);
    const collapsed: MeterChange[] = [];
    for (const change of sorted) {
        const previous = collapsed.at(-1);
        if (previous && previous.beat === change.beat) {
            collapsed[collapsed.length - 1] = change;
        } else {
            collapsed.push(change);
        }
    }
    return collapsed;
}

function segmentAtBeat(
    effectiveChanges: readonly MeterChange[],
    beat: number,
    defaultNumerator: number,
    defaultDenominator: number
): { numerator: number; denominator: number; endBeat: number } {
    let numerator = defaultNumerator;
    let denominator = defaultDenominator;
    let endBeat = Number.POSITIVE_INFINITY;
    for (const change of effectiveChanges) {
        if (change.beat > beat) {
            endBeat = change.beat;
            break;
        }
        numerator = change.numerator;
        denominator = change.denominator;
    }
    return { numerator, denominator, endBeat };
}

export function mockGetConstantMeterInRange({
    changes,
    fromBeat,
    toBeat,
    defaultNumerator,
    defaultDenominator,
}: ConstantMeterQuery): { numerator: number; denominator: number } | null {
    if (!Number.isFinite(fromBeat) || !Number.isFinite(toBeat) || fromBeat >= toBeat) {
        return null;
    }
    const effective = collapseDuplicateBeats(changes);
    let cursor = fromBeat;
    let first = segmentAtBeat(effective, cursor, defaultNumerator, defaultDenominator);
    if (first.endBeat <= fromBeat + GRID_EPSILON && first.endBeat < toBeat && Number.isFinite(first.endBeat)) {
        cursor = first.endBeat;
        first = segmentAtBeat(effective, cursor, defaultNumerator, defaultDenominator);
    }
    if (!isPositiveMeter(first.numerator, first.denominator)) {
        return null;
    }
    while (cursor < toBeat - GRID_EPSILON) {
        const segment = segmentAtBeat(effective, cursor, defaultNumerator, defaultDenominator);
        if (segment.numerator !== first.numerator || segment.denominator !== first.denominator) {
            return null;
        }
        if (!Number.isFinite(segment.endBeat)) {
            break;
        }
        if (segment.endBeat <= cursor) {
            return null;
        }
        cursor = segment.endBeat;
    }
    return { numerator: first.numerator, denominator: first.denominator };
}
