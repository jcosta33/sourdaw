import { channelPitchBendState } from './channelPitchBendState';
import { heldPedalState } from './heldPedalState';

/**
 * Recentre a channel's wheel and lift its held pedals on the Reset All
 * Controllers it has received. Written on admission for the same reason as
 * `admitPitchBend` and `admitHeldPedal`.
 */
export function admitResetAllControllers(channel: number): void {
    channelPitchBendState.delete(channel);
    heldPedalState.delete(channel);
}
