import { forwardedLivePedalKey } from './forwardedLivePedalKey';
import { forwardedLivePedalState, type ForwardedLivePedal } from './forwardedLivePedalState';

/**
 * Remove and return the pedals recorded for a track on any device other than
 * the one its input now reaches (#7685). Their lift can no longer arrive there.
 */
export function takeStrandedForwardedLivePedals(
    target: Readonly<{ trackId: string; deviceId: string }>
): ForwardedLivePedal[] {
    const stranded = [...forwardedLivePedalState.values()].filter(
        (pedal) => pedal.trackId === target.trackId && pedal.deviceId !== target.deviceId
    );
    for (const pedal of stranded) {
        forwardedLivePedalState.delete(forwardedLivePedalKey(pedal));
    }
    return stranded;
}
