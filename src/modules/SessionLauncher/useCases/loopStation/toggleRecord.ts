import { notifyUser } from '#/utils/Notification/notifyUser';

import { loopStationStore } from '../../stores/loopStationStore';

import { beginLoopStationFirstPass } from './beginLoopStationFirstPass';
import { loopSlotAudio } from './loopSlotAudio';
import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';
import { updateLoopSlot } from './updateLoopSlot';

export function toggleRecord(slotId: string): void {
    const slot = loopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (!slot) {
        return;
    }
    switch (slot.state) {
        case 'empty':
            beginLoopStationFirstPass(slot);
            return;
        case 'stopped':
            if (slot.layers.length === 0) {
                beginLoopStationFirstPass(slot);
            } else {
                triggerSlot(slotId);
            }
            return;
        case 'queuedRecord':
        case 'queuedFinish':
        case 'finishing':
            return;
        case 'waiting':
        case 'recording':
            finishRecording(slotId);
            return;
        case 'ready':
        case 'playing':
            notifyUser('This slot already holds a first pass.', 'info');
            return;
        case 'overdubbing':
            updateLoopSlot(slotId, (current) => ({ ...current, state: 'playing' }));
    }
}

function finishRecording(slotId: string): void {
    const owner = loopSlotAudio.get(slotId);
    if (owner?.kind === 'capture') {
        owner.finish();
        return;
    }
    stopSlot(slotId);
    notifyUser('This loop’s recording is no longer available. Start a new pass.', 'error');
}
