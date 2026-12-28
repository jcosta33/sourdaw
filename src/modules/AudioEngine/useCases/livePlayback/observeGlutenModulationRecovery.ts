import { type EngineTransportPosition } from '../../models/EngineTransportPosition';
import { nativeGlutenModulation } from '../../ports/nativeGlutenModulation';

import { authorityIsCurrent } from './authorityIsCurrent';
import { glutenRecoveryState } from './nativeGlutenRecoveryState';
import { type FeedAuthority } from './nativeGlutenRecoveryState';
import { recoveryIsCurrent } from './recoveryIsCurrent';
import { retireGlutenRecoveryObserver as retireObserver } from './retireGlutenRecoveryObserver';

export function observeGlutenModulationRecovery(
    reading: EngineTransportPosition,
    feedEpoch: number,
    sentSeconds: number,
    authority: FeedAuthority
): void {
    if (!authorityIsCurrent(authority)) {
        return;
    }
    glutenRecoveryState.witness = { reading, feedEpoch, authority };
    for (const [id, item] of glutenRecoveryState.pending) {
        const { leaf } = item;
        if (!recoveryIsCurrent(item, reading, feedEpoch)) {
            glutenRecoveryState.pending.delete(id);
            nativeGlutenModulation
                .read('observeGlutenModulationRecovery')
                .cancel(leaf.trackId, leaf.deviceId, leaf.parameterId);
            continue;
        }
        if (!item.ready && reading.running && reading.playing && sentSeconds > item.refusedAt) {
            item.ready = true;
            nativeGlutenModulation
                .read('observeGlutenModulationRecovery')
                .request(leaf.trackId, leaf.deviceId, leaf.parameterId, () => {
                    glutenRecoveryState.pending.delete(id);
                    retireObserver();
                    return (
                        glutenRecoveryState.witness !== null &&
                        glutenRecoveryState.witness.reading.running &&
                        glutenRecoveryState.witness.reading.playing &&
                        recoveryIsCurrent(
                            item,
                            glutenRecoveryState.witness.reading,
                            glutenRecoveryState.witness.feedEpoch
                        )
                    );
                });
        }
    }
    retireObserver();
}
