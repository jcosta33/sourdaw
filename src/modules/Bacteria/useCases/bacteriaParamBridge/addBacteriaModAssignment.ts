import { notifyUser } from '#/utils/Notification/notifyUser';

import { MAX_MOD_ASSIGNMENTS } from '../../models/BacteriaModulationIds';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';

import { writeBacteriaModRoutes } from './writeBacteriaModRoutes';

/** Put `route` at the end of the saved table, as one undo step. */
export function addBacteriaModAssignment(deviceId: string, route: BacteriaModAssignment): Promise<void> {
    return writeBacteriaModRoutes(deviceId, 'Add Bacteria modulation', (saved) => {
        // Checked against the saved table, which already holds any route added just before this one.
        if (saved.length >= MAX_MOD_ASSIGNMENTS) {
            notifyUser(`Bacteria takes at most ${MAX_MOD_ASSIGNMENTS} modulation routes.`, 'warning');
            return null;
        }
        return [...saved, route];
    });
}
