import { rowsEqual } from '../../models/BacteriaModAssignmentsState';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { getBacteriaState } from '../../stores/bacteriaStore';

import { writeBacteriaModRoutes } from './writeBacteriaModRoutes';

function isSameRoute(a: BacteriaModAssignment, b: BacteriaModAssignment): boolean {
    return rowsEqual([a], [b]);
}

/** Remove the route shown at `index` from the saved table, as one undo step. */
export function removeBacteriaModAssignment(deviceId: string, index: number): Promise<void> {
    const shown = getBacteriaState(deviceId).patch.modAssignments;
    const route = shown[index];
    if (!route) {
        return Promise.resolve();
    }
    // Named by what it is: an earlier removal still on its way moves every later place.
    const occurrence = shown.slice(0, index).filter((row) => isSameRoute(row, route)).length;

    return writeBacteriaModRoutes(deviceId, 'Remove Bacteria modulation', (saved) => {
        const places = saved.flatMap((row, place) => (isSameRoute(row, route) ? [place] : []));
        const removed = places[occurrence] ?? places.at(-1);
        return removed === undefined ? null : saved.filter((_, place) => place !== removed);
    });
}
