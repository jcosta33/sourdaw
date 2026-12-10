import { type StorageHydrateOptions } from '#/infra/store/storage/types';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';
import { loopStationRuntimeRoot } from '../../stores/loopStationRuntimeRoot';
import { loopStationStore } from '../../stores/loopStationStore';

import { clearLoopSlotContent } from './clearLoopSlotContent';
import { describeCommittedLoopSlot } from './describeCommittedLoopSlot';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

/** Reconcile saved content without importing runtime ownership from the document. */
export function projectCommittedLoopSlots(options?: StorageHydrateOptions): void {
    const root = captureProjectRootIdentity();
    const state = loopStationStore.value;
    if (!state) {
        return;
    }
    const keepRuntime =
        (loopStationRuntimeRoot.current === undefined || loopStationRuntimeRoot.current === root) &&
        options?.keepLocalRuntimeState !== false;
    loopStationRuntimeRoot.current = root;
    const committed = committedLoopStationStore.value?.slots ?? [];
    const current = new Map(keepRuntime ? state.slots.map((slot) => [slot.id, slot]) : []);
    const restored = committed.map((slot) => {
        const live = current.get(slot.id);
        if (live && jsonValuesEqual(describeCommittedLoopSlot(live), slot)) {
            return live;
        }
        stopLoopSlotAudio(slot.id, true);
        return { ...slot, state: 'stopped' as const, loopCount: 0 };
    });
    const remaining = state.slots.flatMap((live) => {
        if (!keepRuntime) {
            stopLoopSlotAudio(live.id, true);
            return [];
        }
        if (committed.some((slot) => slot.id === live.id)) {
            return [];
        }
        if (committed.some((slot) => slot.trackId === live.trackId && slot.row === live.row)) {
            stopLoopSlotAudio(live.id, true);
            return [];
        }
        if (live.audioBufferId) {
            stopLoopSlotAudio(live.id, true);
            return [clearLoopSlotContent(live)];
        }
        return [live];
    });
    loopStationStore.set({ ...state, slots: [...restored, ...remaining] });
}
