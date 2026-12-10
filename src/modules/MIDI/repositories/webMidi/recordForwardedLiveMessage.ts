import {
    CC_SOSTENUTO_PEDAL,
    CC_SUSTAIN_PEDAL,
    CC_UNA_CORDA_PEDAL,
    isPedalControllerLift,
} from '#/utils/pianoPedalController';

import { forwardedLivePedalKey } from './forwardedLivePedalKey';
import { forwardedLivePedalState } from './forwardedLivePedalState';

const RESET_ALL_CONTROLLERS = 121;
const PEDALS: readonly number[] = [CC_SUSTAIN_PEDAL, CC_SOSTENUTO_PEDAL, CC_UNA_CORDA_PEDAL];

type ForwardedLiveMessage = Readonly<{
    trackId: string;
    deviceId: string;
    channel: number;
    message: Readonly<{ kind: string; controller?: number; value?: number }>;
}>;

/**
 * Note what a live channel message just forwarded to a hosted device does to the
 * pedals the player holds there: a press sets the entry, a release clears it,
 * and Reset All Controllers clears the channel's three. All Notes Off does not:
 * it releases notes but leaves a pedal down on the instrument, so the pedal is
 * still the one to release when input stops reaching the device.
 */
export function recordForwardedLiveMessage({ trackId, deviceId, channel, message }: ForwardedLiveMessage): void {
    if (message.kind !== 'control-change' || message.controller === undefined || message.value === undefined) {
        return;
    }
    const { controller, value } = message;
    if (controller === RESET_ALL_CONTROLLERS) {
        for (const pedal of PEDALS) {
            forwardedLivePedalState.delete(forwardedLivePedalKey({ trackId, deviceId, channel, controller: pedal }));
        }
        return;
    }
    if (!PEDALS.includes(controller)) {
        return;
    }
    const pedal = { trackId, deviceId, channel, controller };
    if (!isPedalControllerLift(controller, value)) {
        forwardedLivePedalState.set(forwardedLivePedalKey(pedal), pedal);
        return;
    }
    forwardedLivePedalState.delete(forwardedLivePedalKey(pedal));
}
