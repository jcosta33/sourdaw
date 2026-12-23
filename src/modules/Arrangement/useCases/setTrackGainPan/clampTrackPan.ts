import { PAN_FIELD_FULL_SCALE } from '../../models/Track';

export { PAN_FIELD_FULL_SCALE };

/**
 * The pan a request for `pan` actually becomes.
 *
 * `setTrackPan` writes through here and `handleSetTrackPan` and the batch
 * projection predict through here, so an inverse's `expectedPan` always equals
 * the stored value; an unclamped request there makes undo conflict forever.
 */
export function clampTrackPan(pan: number): number {
    return Math.max(-PAN_FIELD_FULL_SCALE, Math.min(PAN_FIELD_FULL_SCALE, pan));
}
