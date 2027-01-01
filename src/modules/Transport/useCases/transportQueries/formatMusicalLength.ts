import { formatMeasuredMusicalLength } from '../../models/MusicalPositionFormat';

import { measureMusicalLength } from './measureMusicalLength';
import { type MeterInput } from './meterInput';

/** Format a span in its meter or in quarter notes when its beat unit changes. */
export function formatMusicalLength(input: MeterInput & { startBeat: number; lengthBeats: number }): string {
    return formatMeasuredMusicalLength(measureMusicalLength(input));
}
