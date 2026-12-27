import { trackStore } from '#/modules/Arrangement/stores';

import { getPrintedLatencyShift } from '../latencyCompensation/compensation/getPrintedLatencyShift';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { unprintedDeviceTypes } from './unprintedDeviceTypes';

/**
 * Printed latency carried at the head of a frozen buffer for a track whose
 * freeze record predates `renderSettings.printedLatencySeconds`.
 *
 * Mirrors freeze's `keepLive` print: full-chain inserts stay printed (only
 * withheld device types are omitted), and outgoing route delay is excluded.
 */
export function getFrozenTrackPrintedLatency(trackId: string, input?: LatencyCompensationInput): number {
    const tracks = input ? input.tracks : trackStore.value?.tracks;
    const track = tracks?.find((candidate) => candidate.id === trackId);
    if (!track || !Array.isArray(track.devices)) {
        return 0;
    }

    return Math.max(
        0,
        getPrintedLatencyShift(trackId, input, unprintedDeviceTypes(track.devices, true), {
            includeOutputRouteDelay: false,
        })
    );
}
