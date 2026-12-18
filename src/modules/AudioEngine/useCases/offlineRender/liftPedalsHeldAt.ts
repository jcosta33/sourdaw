import { type DeviceControllerRequest } from '../../repositories/deviceStrategy/AudioDeviceStrategy';

import { comparePendingWorkletEvents } from './comparePendingWorkletEvents';
import { listHeldPedalLifts } from './heldPedalLifts';
import { type PendingControlWorkletEvent } from './types';

/**
 * The control events that lift every pedal still down at `endSeconds`, which a
 * strip's render queues beside its stored moves. The moves are read in the order
 * dispatch plays them (`comparePendingWorkletEvents`: by time, a clip's closing
 * line first), not in clip-list order, so a pedal pressed by one clip on the
 * frame another closes holds as it sounds.
 */
export function liftPedalsHeldAt(
    controlEvents: readonly PendingControlWorkletEvent[],
    endSeconds: number,
    dispatch: (request: DeviceControllerRequest) => void
): PendingControlWorkletEvent[] {
    const playedInOrder = controlEvents.toSorted(comparePendingWorkletEvents);
    return listHeldPedalLifts(playedInOrder, endSeconds).map(({ controller }) => ({
        type: 'control',
        dispatch,
        time: endSeconds,
        controller,
        value: 0,
    }));
}
