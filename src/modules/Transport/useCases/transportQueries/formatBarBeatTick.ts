import { getBarBeatAtPosition, GRID_EPSILON } from '../../models/TimeSignatureMap';

import { type MeterInput } from './meterInput';

/**
 * A timeline beat as 1-based `bar.beat` through the given meter map, followed by the position
 * readout's three-digit tick where the beat lies off the metrical grid.
 */
export function formatBarBeatTick({
    beat: position,
    changes,
    defaultNumerator,
    defaultDenominator,
}: MeterInput & { beat: number }): string {
    // The tolerance keeps a position built from a tick from reading one tick earlier.
    const { bar, beat, tick } = getBarBeatAtPosition(
        changes,
        position + GRID_EPSILON,
        defaultNumerator,
        defaultDenominator
    );
    if (tick === 0) {
        return `${bar}.${beat}`;
    }
    return `${bar}.${beat}.${String(tick).padStart(3, '0')}`;
}
