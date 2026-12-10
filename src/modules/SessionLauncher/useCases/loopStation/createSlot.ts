import { getNextSlotId } from '../../repositories/loopStationIdCounter/getNextSlotId';
import { loopStationStore } from '../../stores/loopStationStore';

import { executeLoopSlotGesture } from './executeLoopSlotGesture';

export function createSlot(trackId: string, row: number, column: number): Promise<void> {
    if (!loopStationStore.value) {
        return Promise.resolve();
    }
    return executeLoopSlotGesture({ kind: 'create', pad: { id: getNextSlotId(), trackId, row, column } });
}
