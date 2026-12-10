import { takeStrandedForwardedLivePedals } from '../../repositories/webMidi/takeStrandedForwardedLivePedals';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

/**
 * Free the pedals the player holds on a device the track's live input no longer
 * reaches (#7685): its hosted sink moved, became a built-in instrument or a
 * MIDI transform device, or went away. A value-0 pedal through the same route
 * frees the instrument's sustain and clears the engine's note.
 */
export function liftStrandedForwardedPedals(
    send: typeof sendNativeLiveMidiChannel,
    target: Readonly<{ trackId: string; hostedSinkId: string | null }>
): void {
    const stranded = takeStrandedForwardedLivePedals({ trackId: target.trackId, deviceId: target.hostedSinkId });
    for (const { deviceId, channel, controller } of stranded) {
        void send({
            trackId: target.trackId,
            deviceId,
            channel,
            message: { kind: 'control-change', controller, value: 0 },
        });
    }
}
