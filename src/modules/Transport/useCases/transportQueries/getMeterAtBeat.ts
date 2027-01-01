import { snapToSixteenthBoundary } from '../../models/MusicalPositionFormat';
import { getTimeSignatureAtBeat } from '../../models/TimeSignatureMap';

import { type MeterInput } from './meterInput';

/** The meter in force at a timeline beat, by the same snapping `getBarNumberAtBeat` counts with. */
export function getMeterAtBeat({
    beat,
    changes,
    defaultNumerator,
    defaultDenominator,
}: MeterInput & { beat: number }): {
    numerator: number;
    denominator: number;
} {
    return getTimeSignatureAtBeat(changes, snapToSixteenthBoundary(beat), defaultNumerator, defaultDenominator);
}
