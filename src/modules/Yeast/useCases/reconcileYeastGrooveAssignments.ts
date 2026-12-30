import { batchStoreUpdates } from '#/infra/store/createStore';
import { grooveTemplateStore } from '#/modules/MIDI/stores';
import { getScopedGrooveConsumerId, restoreGrooveAssignment } from '#/modules/MIDI/useCases';

import { LEGACY_SHARED_RACK_DEVICE_ID, readAllYeastRackEntries } from '../stores/yeastStore';

import { YEAST_GROOVE_OWNER_ID } from './getYeastGrooveAssignment';
import { readReachableYeastDeviceIds } from './readReachableYeastDeviceIds';

export function reconcileYeastGrooveAssignments(): boolean {
    const grooveState = grooveTemplateStore.value;
    if (!grooveState) {
        return false;
    }

    // The live-consumer set is the union of groove processors across EVERY
    // device rack a track, stored arrangement or undo entry can still reach,
    // not just the active one: this runs on every rack commit and on project
    // hydration, and a single-rack view would strip the groove assignments of
    // every other device — then persist the loss on the next save. A removed
    // device's rack stays live while undo can restore it; once nothing reaches
    // it, its processors no longer keep their assignments alive.
    const reachable = readReachableYeastDeviceIds();
    const liveConsumerIds = new Set<string>();
    for (const entry of readAllYeastRackEntries()) {
        if (entry.deviceId !== LEGACY_SHARED_RACK_DEVICE_ID && !reachable.has(entry.deviceId)) {
            continue;
        }
        for (const processor of entry.state.processors) {
            if (processor.type !== 'groove') {
                continue;
            }
            liveConsumerIds.add(processor.id);
            liveConsumerIds.add(getScopedGrooveConsumerId({ ownerId: YEAST_GROOVE_OWNER_ID, localId: processor.id }));
        }
    }

    let grooveChanged = false;
    batchStoreUpdates(() => {
        for (const assignment of grooveState.assignments) {
            if (assignment.consumerType !== 'yeast-processor' || liveConsumerIds.has(assignment.consumerId)) {
                continue;
            }
            const result = restoreGrooveAssignment({
                consumerType: assignment.consumerType,
                consumerId: assignment.consumerId,
                assignment: null,
            });
            grooveChanged = result.status === 'written' || grooveChanged;
        }
    });
    return grooveChanged;
}
