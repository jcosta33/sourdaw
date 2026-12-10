import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { loopStationStore } from '../../stores/loopStationStore';
import { loopSlotAudio } from './loopSlotAudio';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function changeLoopHistory(slotId: string, direction: 'undo' | 'redo'): void {
    const state = loopStationStore.value;
    const slot = state?.slots.find((candidate) => candidate.id === slotId);
    if (!state || !slot) return;
    const owner = loopSlotAudio.get(slotId);
    if (owner?.kind === 'loop' && owner.overdub) return;
    const history = owner?.kind === 'loop' ? owner.history : undefined;
    if (
        history &&
        history.direction === direction &&
        owner?.kind === 'loop' &&
        owner.bufferId === slot.audioBufferId &&
        history.root === captureProjectRootIdentity()
    ) {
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
            slots: state.slots.map((candidate) =>
                candidate === slot
                    ? {
                          ...slot,
                          audioBufferId: history.bufferId,
                          layers: history.layers,
                          overdubHistory: nextDirection,
                      }
                    : candidate
            ),
        });
        return;
    }
    if (direction !== 'undo' || slot.overdubHistory || slot.layers.length === 0 || slot.layers.at(-1)?.mixedOverdub)
        return;
    const layers = slot.layers.slice(0, -1);
    if (layers.length) {
        loopStationStore.set({
            ...state,
            slots: state.slots.map((candidate) => (candidate === slot ? { ...slot, layers } : candidate)),
        });
        return;
    }
    stopLoopSlotAudio(slotId, true);
    const { audioBufferId: _bufferId, ...metadata } = slot;
    loopStationStore.set({
        ...state,
        slots: state.slots.map((candidate) =>
            candidate === slot ? { ...metadata, layers, state: 'empty' as const } : candidate
        ),
    });
}

export function undoLastLayer(slotId: string): void {
    changeLoopHistory(slotId, 'undo');
}
