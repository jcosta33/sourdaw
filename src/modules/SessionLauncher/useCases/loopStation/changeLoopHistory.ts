import { logger } from '#/infra/logger/appLogger';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { loopStationStore, type LoopSlot, type LoopStationState } from '../../stores/loopStationStore';

import { loopSlotAudio, type LoopSlotPlayback } from './loopSlotAudio';
import { undoLastLayer } from './undoLastLayer';

export function changeLoopHistory(slotId: string, direction: 'undo' | 'redo'): void {
    const state = loopStationStore.value;
    const slot = state?.slots.find((candidate) => candidate.id === slotId);
    if (!state || !slot) {
        return;
    }
    const owner = loopSlotAudio.get(slotId);
    if (owner?.kind === 'loop') {
        if (owner.overdub) {
            return;
        }
        const history = owner.history;
        if (history && canRestoreHistory(slot, owner, history, direction)) {
            replaceHistory({ state, slot, owner, history, direction });
            return;
        }
    }
    if (direction === 'undo') {
        undoLastLayer(slotId);
    }
}

function canRestoreHistory(
    slot: LoopSlot,
    owner: LoopSlotPlayback,
    history: NonNullable<LoopSlotPlayback['history']>,
    direction: 'undo' | 'redo'
): boolean {
    return (
        history.direction === direction &&
        owner.bufferId === slot.audioBufferId &&
        history.root === captureProjectRootIdentity()
    );
}

function replaceHistory({
    state,
    slot,
    owner,
    history,
    direction,
}: {
    state: LoopStationState;
    slot: LoopSlot;
    owner: LoopSlotPlayback;
    history: NonNullable<LoopSlotPlayback['history']>;
    direction: 'undo' | 'redo';
}): void {
    const buffer = getCachedAudioBuffer({ bufferId: history.bufferId });
    if (!buffer) {
        notifyUser('The previous loop audio is unavailable.', 'error');
        return;
    }
    try {
        owner.playing?.replaceBuffer(buffer);
    } catch (error) {
        logger.error(new Error('Loop Station history replacement failed', { cause: error }));
        notifyUser('The loop could not be restored. Try again.', 'error');
        return;
    }
    const nextDirection = direction === 'undo' ? 'redo' : 'undo';
    owner.history = {
        bufferId: owner.bufferId,
        cacheHold: owner.cacheHold,
        layers: slot.layers,
        direction: nextDirection,
        root: history.root,
    };
    owner.bufferId = history.bufferId;
    owner.cacheHold = history.cacheHold;
    loopStationStore.set({
        ...state,
        slots: state.slots.map((candidate) => {
            if (candidate !== slot) {
                return candidate;
            }
            return { ...slot, audioBufferId: history.bufferId, layers: history.layers, overdubHistory: nextDirection };
        }),
    });
}
