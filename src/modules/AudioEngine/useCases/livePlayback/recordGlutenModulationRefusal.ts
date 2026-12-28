import { modulationStore } from '#/modules/Automation/stores';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { type AudioGraphBackend, type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';
import { nativeGlutenModulation } from '../../ports/nativeGlutenModulation';

import { authorityIsCurrent } from './authorityIsCurrent';
import { glutenRecoveryKey as key } from './glutenRecoveryKey';
import { glutenRecoveryState } from './nativeGlutenRecoveryState';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { retireGlutenRecoveryObserver as retireObserver } from './retireGlutenRecoveryObserver';

function hasCurrentWitness(
    captured: typeof glutenRecoveryState.witness,
    backend: AudioGraphBackend
): captured is NonNullable<typeof glutenRecoveryState.witness> {
    return (
        captured !== null &&
        glutenRecoveryState.witness?.feedEpoch === captured.feedEpoch &&
        authorityIsCurrent(captured.authority) &&
        captured.authority.backend === backend
    );
}

export function recordGlutenModulationRefusal(
    leaf: AudioGraphDeviceParameterTarget,
    backend: AudioGraphBackend,
    captured: typeof glutenRecoveryState.witness
): void {
    if (!hasCurrentWitness(captured, backend)) {
        return;
    }
    const reading = captured.reading;
    if (
        !reading.playing ||
        !reading.engineIncarnation ||
        !reading.engineId ||
        !nativeGlutenModulation
            .read('recordGlutenModulationRefusal')
            .isOwned(leaf.trackId, leaf.deviceId, leaf.parameterId)
    ) {
        return;
    }
    nativeGlutenModulation.read('recordGlutenModulationRefusal').cancel(leaf.trackId, leaf.deviceId, leaf.parameterId);
    glutenRecoveryState.pending.set(key(leaf), {
        leaf,
        backend,
        sessionEpoch: nativeLiveGraphSession.rearmEpoch,
        root: captureProjectRootIdentity(),
        incarnation: reading.engineIncarnation,
        engineId: reading.engineId,
        refusedAt: performance.now() / 1000,
        feedEpoch: captured.feedEpoch,
        ready: false,
    });
    glutenRecoveryState.unsubscribe ??= modulationStore.subscribe(() => {
        for (const [id, item] of glutenRecoveryState.pending) {
            const { leaf: target } = item;
            if (
                !nativeGlutenModulation
                    .read('recordGlutenModulationRefusal')
                    .isOwned(target.trackId, target.deviceId, target.parameterId)
            ) {
                glutenRecoveryState.pending.delete(id);
                nativeGlutenModulation
                    .read('recordGlutenModulationRefusal')
                    .cancel(target.trackId, target.deviceId, target.parameterId);
            }
        }
        retireObserver();
    });
}
