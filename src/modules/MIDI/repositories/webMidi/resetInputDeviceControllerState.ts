import { channelPitchBendState } from './channelPitchBendState';
import { heldPedalState } from './heldPedalState';
import { notifyInputReset } from './notifyInputReset';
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
 * The reset is announced first (`notifyInputReset`), while the state it drops
 * still stands, so the use case answering it can release what the input held
 * on hosted devices it no longer reaches.
 */
export function resetInputDeviceControllerState(): void {
    notifyInputReset();
    resetChannelControllerState();
    heldPedalState.clear();
    channelPitchBendState.clear();
}
