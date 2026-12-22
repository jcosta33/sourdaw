import { getBarStartBeat } from '#/modules/Transport/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { readChordMeter } from './readChordMeter';

/** A bar position is the meter map's own bar start, so it holds across every meter change. */
export function readBarPositionBeat(bar: number, context: ProjectContext): number | null {
    if (readChordMeter(context) === null) {
        return null;
    }
    return getBarStartBeat(bar);
}
