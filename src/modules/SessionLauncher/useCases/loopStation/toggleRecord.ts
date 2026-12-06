import { notifyUser } from '#/utils/Notification/notifyUser';

import { loopStationStore } from '../../stores/loopStationStore';

import { beginLoopStationFirstPass } from './beginLoopStationFirstPass';
import { loopSlotAudio } from './loopSlotAudio';
import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';
import { updateLoopSlot } from './updateLoopSlot';

export function toggleRecord(slotId: string): void {
    const state = loopStationStore.value;
    const slot = state?.slots.find((candidate) => candidate.id === slotId);
    if (!state || !slot) {
        return;
    }

    if (slot.state === 'empty' || (slot.state === 'stopped' && slot.layers.length === 0)) {
        beginLoopStationFirstPass(slot);
        return;
    }
    if (slot.state === 'finishing') {
        return;
    }
    if (slot.state === 'waiting' || slot.state === 'recording') {
        const owner = loopSlotAudio.get(slotId);
        if (owner?.kind === 'capture') {
            owner.finish();
        } else {
            stopSlot(slotId);
            notifyUser('This loop’s recording is no longer available. Start a new pass.', 'error');
        }
        return;
    }
    if (slot.state === 'stopped') {
        triggerSlot(slotId);
        return;
    }
    if (slot.state === 'playing') {
        notifyUser('This slot already holds a first pass.', 'info');
        return;
    }
    updateLoopSlot(slotId, (current) => ({ ...current, state: 'playing' }));
}
