import { BEAT_EPSILON } from '../../models/TempoMap';
import { getBarAtBeat, getTimeSignatureSegmentAtBeat, type TimeSignatureChange } from '../../models/TimeSignatureMap';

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
    isMidBarEvent: boolean;
    differsFromBase: boolean;
    hasBeatZeroOverride: boolean;
};

export function resolveTimeSignatureFieldState(
    input: ResolveTimeSignatureFieldStateInput
): ResolveTimeSignatureFieldStateOutput {
    const safeBeat = Number.isFinite(input.beat) ? input.beat : 0;
    const segment = getTimeSignatureSegmentAtBeat(
        input.changes,
        safeBeat,
        input.defaultNumerator,
        input.defaultDenominator
    );
    const isEventTarget = segment.startBeat > BEAT_EPSILON;
    const isMidBarEvent =
        isEventTarget &&
        !getBarAtBeat(input.changes, segment.startBeat, input.defaultNumerator, input.defaultDenominator).opensBar;
    const hasBeatZeroOverride = input.changes.some(
        (change) =>
            Math.abs(change.beat) <= BEAT_EPSILON &&
            (change.numerator !== input.defaultNumerator || change.denominator !== input.defaultDenominator)
    );

    return {
        numerator: segment.numerator,
        denominator: segment.denominator,
        baseNumerator: input.defaultNumerator,
        baseDenominator: input.defaultDenominator,
        changeBeat: isEventTarget ? segment.startBeat : null,
        editTarget: isEventTarget ? 'event' : 'base',
        isMidBarEvent,
        differsFromBase:
            segment.numerator !== input.defaultNumerator || segment.denominator !== input.defaultDenominator,
        hasBeatZeroOverride,
    };
}
