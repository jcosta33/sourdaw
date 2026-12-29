import { measureMusicalLengthParts } from '../../models/MusicalPositionFormat';

import { type MeterInput } from './meterInput';

type MeasureInput = MeterInput & { startBeat: number; lengthBeats: number };

/** Measure a span in its meter or in quarter notes when its beat unit changes. */
export function measureMusicalLength({ startBeat, lengthBeats, changes, ...defaults }: MeasureInput) {
    return measureMusicalLengthParts(changes, startBeat, lengthBeats, defaults);
}
