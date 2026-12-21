import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { type OfflineAdjustmentBus } from './createOfflineAdjustmentBusChain';

/** Route one chain: source → first bus → … → last bus → destination (live `AdjustmentLayerRuntime.wireChain`). */
export function wireAdjustmentBusChain(
    source: AudioNode,
    buses: readonly OfflineAdjustmentBus[],
    destination: AudioNode,
    context: BaseAudioContext
): void {
    const sum = offlineDeterministicSum(context);
    if (buses.length === 0) {
        sum.connect(source, destination);
        return;
    }
    sum.connect(source, buses[0]!.inputNode);
    for (let index = 0; index < buses.length; index++) {
        const next = buses[index + 1];
        if (next) {
            sum.connect(buses[index]!.outputNode, next.inputNode);
        } else {
            sum.connect(buses[index]!.outputNode, destination);
        }
    }
}
