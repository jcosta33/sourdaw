import { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { forwardedLivePedalState } from '../../repositories/webMidi/forwardedLivePedalState';

/**
 * Lift every pedal the player holds on a hosted device (#7685).
 *
 * The player's lift reaches the instrument only while input reaches it, so when
 * the target track changes, the input is reset or unplugged, or the input is torn
 * down, a pedal pressed there would stay held (and the engine would go on
 * treating it as the player's foot for every later stored press). A value-0
 * pedal through the same route frees the instrument's sustain and clears the
 * engine's mark.
 */
export function releaseForwardedLivePedals(): void {
    const pedals = [...forwardedLivePedalState.values()];
    forwardedLivePedalState.clear();
    for (const { trackId, deviceId, channel, controller } of pedals) {
        void sendNativeLiveMidiChannel({
            trackId,
            deviceId,
            channel,
            message: { kind: 'control-change', controller, value: 0 },
        });
    }
}
