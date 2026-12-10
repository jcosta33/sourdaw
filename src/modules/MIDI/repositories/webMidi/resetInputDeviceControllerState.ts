import { channelPitchBendState } from './channelPitchBendState';
import { heldPedalState } from './heldPedalState';
import { notifyLiveHostedHoldRelease } from './notifyLiveHostedHoldRelease';
import { resetChannelControllerState } from './resetChannelControllerState';

/**
 * Drop everything the live input's controller told us about itself: the decoded
 * channel state, the pedals it holds down and the pitch wheel's position.
 *
 * Called from the device reset / teardown paths only. A transport reset keeps
 * the pedals and the wheel (`resetChannelControllerState` alone), because a
 * pedal or wheel held through a stop or a seek is still held when the next take
 * begins.
 *
 * Input no longer reaches the hosted devices it was forwarded to, so the pedals
 * and the wheel it holds there are released first (`notifyLiveHostedHoldRelease`).
 */
export function resetInputDeviceControllerState(): void {
    notifyLiveHostedHoldRelease();
    resetChannelControllerState();
    heldPedalState.clear();
    channelPitchBendState.clear();
}
