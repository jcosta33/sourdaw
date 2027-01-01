import { notifyUser } from '#/utils/Notification/notifyUser';

import { DEFAULT_OVERDUB_FEEDBACK, loopStationStore, type LoopSlot } from '../../stores/loopStationStore';

import { beginLoopStationFirstPass } from './beginLoopStationFirstPass';
import { beginLoopStationOverdub } from './beginLoopStationOverdub';
import { loopSlotAudio } from './loopSlotAudio';
import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';

export function toggleRecord(slotId: string, feedback?: number): void {
    const slot = loopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (!slot) {
        return;
    }
    const { state } = slot;
    if (state === 'empty' || (state === 'stopped' && slot.layers.length === 0)) {
        beginLoopStationFirstPass(slot);
        return;
    }
    if (state === 'stopped') {
        triggerSlot(slotId);
        return;
    }
    if (state === 'waiting' || state === 'recording') {
        finishRecording(slotId);
        return;
    }
    recordOverExistingLoop(slot, feedback ?? slot.overdubFeedback ?? DEFAULT_OVERDUB_FEEDBACK);
}

function recordOverExistingLoop(slot: LoopSlot, feedback: number): void {
    if (slot.state === 'ready') {
        notifyUser('This slot already holds a first pass.', 'info');
        return;
    }
    if (slot.state !== 'playing' && slot.state !== 'overdubbing') {
        return;
    }
    if (!Number.isFinite(feedback) || feedback < 0 || feedback > 100) {
        notifyUser('Overdub feedback must be between 0 and 100%.', 'warning');
        return;
    }
    beginLoopStationOverdub(slot, feedback / 100);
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
