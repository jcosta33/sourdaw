import { isPedalControllerLift } from '#/utils/pianoPedalController';

import { type LiveHoldRelease } from './releaseLiveHoldsReportingFailure';

type LiveHold = NonNullable<LiveHoldRelease['holds']>[number];

const PEDAL_HOLDS: Readonly<Record<number, LiveHold>> = {
    64: 'sustain',
    66: 'sostenuto',
    67: 'soft',
};

/**
 * The holds a lift of this controller lets go on its channel, or `null` when
 * the value leaves the pedal engaged or the controller is no pedal. The lift
 * is the one stored playback applies (`isPedalControllerLift`).
 */
export function readPedalLift(controller: number, value: number): Pick<LiveHoldRelease, 'holds'> | null {
    const hold = PEDAL_HOLDS[controller];
    return hold !== undefined && isPedalControllerLift(controller, value) ? { holds: [hold] } : null;
}
