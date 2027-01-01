import { DEFAULT_OVERDUB_FEEDBACK, loopStationStore } from '../../stores/loopStationStore';

import { updateLoopSlot } from './updateLoopSlot';

export function setSlotOverdubFeedback(slotId: string, feedback: number): void {
    if (!Number.isFinite(feedback) || feedback < 0 || feedback > 100) {
        return;
    }
    const slot = loopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (!slot || slot.layers.length === 0) {
        return;
    }
    const nextFeedback = feedback === DEFAULT_OVERDUB_FEEDBACK ? undefined : feedback;
    if (slot.overdubFeedback === nextFeedback) {
        return;
    }
    updateLoopSlot(slotId, (current) => {
        if (nextFeedback === undefined) {
            const { overdubFeedback: _overdubFeedback, ...rest } = current;
            return rest;
        }
        return { ...current, overdubFeedback: nextFeedback };
    });
}
