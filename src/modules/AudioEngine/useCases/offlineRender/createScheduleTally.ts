import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { type OfflineScheduleTally } from './types';

/** An empty tally for a subgraph render, carrying the figures it compensated and printed by. */
export function createScheduleTally(
    latency: LatencyCompensationInput,
    printedLatencySeconds: number
): OfflineScheduleTally {
    return {
        scheduledNotes: 0,
        scheduledBuffers: [],
        withheldDeviceTypes: [],
        compensationInput: latency,
        printedLatencySeconds,
    };
}
