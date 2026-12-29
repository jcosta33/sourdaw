import { batchStoreUpdates } from '#/infra/store/createStore';

import { retireCrumbsTelemetry } from '../stores/crumbsTelemetryLease';
import { notifyCrumbsProjectRetirement } from '../stores/crumbsProjectRetirement';
import { crumbsStore, removeInstance } from '../stores/crumbsStore';
import { padStore, removePadInstance } from '../stores/padStore';
import { retireCrumbsPairedReconciles } from '../stores/sampleLoadGate';
import { sliceStore, removeSliceInstance } from '../stores/sliceStore';

/** Retire session state before a newly installed project is projected. */
export function retireCrumbsProjectSessions(): void {
    retireCrumbsTelemetry();
    notifyCrumbsProjectRetirement();
    retireCrumbsPairedReconciles();
    const ids = new Set([
        ...Object.keys(crumbsStore.value ?? {}),
        ...Object.keys(padStore.value ?? {}),
        ...Object.keys(sliceStore.value ?? {}),
    ]);
    batchStoreUpdates(() => {
        for (const id of ids) {
            removeInstance(id);
            removePadInstance(id);
            removeSliceInstance(id);
        }
    });
}
