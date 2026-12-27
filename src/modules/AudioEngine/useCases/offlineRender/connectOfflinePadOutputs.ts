import { type OfflineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { type OfflineTrackStrip } from './types';

/** Route each grouped pad's strip output into its parent strip input through the deterministic sum. */
export function connectOfflinePadOutputs(
    pads: readonly { id: string }[],
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>,
    destination: AudioNode,
    sum: OfflineDeterministicSum
): void {
    for (const pad of pads) {
        const padStrip = trackStripsById.get(pad.id);
        if (padStrip) {
            sum.connect(padStrip.outputNode, destination);
        }
    }
}
