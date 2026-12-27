import { BEAT_EPSILON } from '../../models/TempoMap';
import { getTimeSignatureSegmentAtBeat, type TimeSignatureChange } from '../../models/TimeSignatureMap';

type ResolveTimeSignatureFieldStateInput = {
    changes: readonly TimeSignatureChange[];
    beat: number;
    defaultNumerator: number;
    defaultDenominator: number;
};

type TimeSignatureEditTargetKind = 'base' | 'event';

type ResolveTimeSignatureFieldStateOutput = {
    numerator: number;
    denominator: number;
    baseNumerator: number;
    baseDenominator: number;
    changeBeat: number | null;
    editTarget: TimeSignatureEditTargetKind;
    differsFromBase: boolean;
    hasBeatZeroOverride: boolean;
};

export function resolveTimeSignatureFieldState(
    input: ResolveTimeSignatureFieldStateInput
): ResolveTimeSignatureFieldStateOutput {
    const segment = getTimeSignatureSegmentAtBeat(
        input.changes,
        input.beat,
        input.defaultNumerator,
        input.defaultDenominator
    );
    const isEventTarget = segment.startBeat > BEAT_EPSILON;
    const hasBeatZeroOverride = input.changes.some((change) => Math.abs(change.beat) <= BEAT_EPSILON);

    return {
        numerator: segment.numerator,
        denominator: segment.denominator,
        baseNumerator: input.defaultNumerator,
        baseDenominator: input.defaultDenominator,
        changeBeat: isEventTarget ? segment.startBeat : null,
        editTarget: isEventTarget ? 'event' : 'base',
        differsFromBase:
            segment.numerator !== input.defaultNumerator || segment.denominator !== input.defaultDenominator,
        hasBeatZeroOverride,
    };
}
