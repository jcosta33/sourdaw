import { logger } from '#/infra/logger/appLogger';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';
import { loopStationStore, type LoopSlot } from '../../stores/loopStationStore';

import { loopSlotAudio, type LoopSlotPlayback } from './loopSlotAudio';
import { publishCommittedLoopTake } from './publishCommittedLoopTake';
import { undoLastLayer } from './undoLastLayer';
import { updateLoopSlot } from './updateLoopSlot';

export async function changeLoopHistory(slotId: string, direction: 'undo' | 'redo'): Promise<void> {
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
            await replaceHistory({ slot, owner, history, direction });
            return;
        }
    }
    if (direction === 'undo') {
        await undoLastLayer(slotId);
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

async function replaceHistory({
    slot,
    owner,
    history,
    direction,
}: {
    slot: LoopSlot;
    owner: LoopSlotPlayback;
    history: NonNullable<LoopSlotPlayback['history']>;
    direction: 'undo' | 'redo';
}): Promise<void> {
    const buffer = getCachedAudioBuffer({ bufferId: history.bufferId });
    if (!buffer) {
        notifyUser('The previous loop audio is unavailable.', 'error');
        return;
    }
    const nextDirection = direction === 'undo' ? 'redo' : 'undo';
    const committed = committedLoopStationStore.value?.slots.find((candidate) => candidate.id === slot.id);
    if (!committed) {
        if (replacePlaybackBuffer(owner, buffer)) {
            publishHistory({ slot, owner, history, nextDirection });
        }
        return;
    }
    const originalBuffer = getCachedAudioBuffer({ bufferId: owner.bufferId });
    if (!replacePlaybackBuffer(owner, buffer)) {
        return;
    }
    const installation = { applied: false };
    try {
        await publishCommittedLoopTake({
            slot: { ...committed, audioBufferId: history.bufferId, layers: history.layers },
            previousBufferId: committed.audioBufferId,
            isCurrent: () =>
                captureProjectRootIdentity() === history.root &&
                loopSlotAudio.get(slot.id) === owner &&
                owner.history === history &&
                owner.bufferId === committed.audioBufferId,
            install: () => {
                installation.applied = true;
                publishHistory({ slot, owner, history, nextDirection });
            },
        });
    } catch (error) {
        logger.error(new Error('Loop Station history commit failed', { cause: error }));
        notifyUser('The loop could not be restored. Try again.', 'error');
    } finally {
        if (
            !installation.applied &&
            loopSlotAudio.get(slot.id) === owner &&
            originalBuffer &&
            captureProjectRootIdentity() === history.root
        ) {
            replacePlaybackBuffer(owner, originalBuffer);
        }
    }
}

function replacePlaybackBuffer(owner: LoopSlotPlayback, buffer: AudioBuffer): boolean {
    try {
        owner.playing?.replaceBuffer(buffer);
        return true;
    } catch (error) {
        logger.error(new Error('Loop Station history replacement failed', { cause: error }));
        notifyUser('The loop could not be restored. Try again.', 'error');
        return false;
    }
}

function publishHistory({
    slot,
    owner,
    history,
    nextDirection,
}: {
    slot: LoopSlot;
    owner: LoopSlotPlayback;
    history: NonNullable<LoopSlotPlayback['history']>;
    nextDirection: 'undo' | 'redo';
}): void {
    const current = loopStationStore.value?.slots.find((candidate) => candidate.id === slot.id) ?? slot;
    owner.history = {
        bufferId: owner.bufferId,
        cacheHold: owner.cacheHold,
        layers: current.layers,
        direction: nextDirection,
        root: history.root,
    };
    owner.bufferId = history.bufferId;
    owner.cacheHold = history.cacheHold;
    updateLoopSlot(slot.id, (candidate) => ({
        ...candidate,
        audioBufferId: history.bufferId,
        layers: history.layers,
        overdubHistory: nextDirection,
    }));
}
