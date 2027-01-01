import { logger } from '#/infra/logger/appLogger';
import { createTrack, getTrackStoreState } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    discardRecoverableRecording,
    ensureCachedAudioBuffersDurable,
    openCachedAudioBufferHold,
    readRecoveredRecordingPcm,
} from '#/modules/AudioEngine/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { getSettledProjectId, projectStore } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { recoveredRecordingsStore, type RecoverableRecordingTakeItem } from '../../stores/recoveredRecordingsStore';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { DEFAULT_TEMPO_BPM } from '../../stores/transportStore';
import { beatAtSecondsFromAnchor } from '../playheadScheduler/beatAtSecondsFromAnchor';
import { getTransportState } from '../transportQueries/getTransportState';

import { commitRecoveredAudioRecording } from './commitRecoveredAudioRecording';

const RECOVERED_CLIP_NAME = 'Recovered recording — align before playback';

async function retainNewTrackAudioDurability(bufferId: string): Promise<void> {
    try {
        const receipt = await ensureCachedAudioBuffersDurable([bufferId]);
        if (receipt.status !== 'durable') {
            throw new Error(`Recovered audio persistence ${receipt.status}`);
        }
        try {
            if (!receipt.isCurrent()) {
                throw new Error('Recovered audio persistence was superseded');
            }
        } finally {
            receipt.release();
        }
    } catch (error: unknown) {
        logger.error(new Error('Recovered audio could not be made durable', { cause: error }));
        notifyUser(
            'The muted recording is still in this project, but its audio could not be saved. Keep the project open and try saving again.',
            'error'
        );
    }
}

async function commitOnNewAudioTrack(input: {
    take: RecoverableRecordingTakeItem;
    bufferId: string;
    startBeat: number;
    endBeat: number;
    stillOwnsRoot: () => boolean;
}): Promise<boolean> {
    const { take, bufferId, startBeat, endBeat, stillOwnsRoot } = input;
    const newTrack = createTrack({
        name: take.trackName || 'Recovered Audio',
        kind: 'audio',
    });
    try {
        const result = await executeAppActionBatch(
            [
                {
                    type: 'addTrack',
                    payload: {
                        id: newTrack.id,
                        name: newTrack.name,
                        kind: newTrack.kind,
                        color: newTrack.color,
                        initialAlternativeId: newTrack.activeAlternativeId,
                    },
                },
                {
                    type: 'addClip',
                    payload: {
                        trackId: newTrack.id,
                        startBeat,
                        endBeat,
                        name: RECOVERED_CLIP_NAME,
                        type: 'audio',
                        audioBufferId: bufferId,
                        muted: true,
                    },
                },
            ],
            {
                groupId: `recover-recording-${take.takeId}`,
                groupLabel: 'Recover unfinished recording',
                source: 'manual',
                requireCompensation: true,
                shouldExecute: stillOwnsRoot,
            }
        );
        const committed = result.status === 'committed' || result.status === 'committed-with-warning';
        if (!committed) {
            return false;
        }
        notifyUser('Audio kept as a muted recording. Align it before playback, then save your project.', 'warning');
        await retainNewTrackAudioDurability(bufferId);
        return true;
    } catch (error: unknown) {
        logger.error(new Error('Recovered recording could not be added to a new track', { cause: error }));
        notifyUser(
            'The recovered audio could not be added to this project. Keep the project open and try saving again.',
            'error'
        );
        return false;
    }
}

function removeTakeFromStore(takeId: string): void {
    recoveredRecordingsStore.update((current) =>
        current ? { ...current, takes: current.takes.filter((item) => item.takeId !== takeId) } : current
    );
}

/**
 * Decode a crash-recovered OPFS take, commit it as a muted clip (creating a
 * new audio track when its original track is absent), and discard the OPFS
 * temp artifacts only once the project commit succeeds.
 */
export async function recoverCrashedRecording(takeId: string): Promise<boolean> {
    const take = recoveredRecordingsStore.value?.takes.find((item) => item.takeId === takeId);
    if (!take) {
        return false;
    }
    const settledProjectId = getSettledProjectId() ?? null;
    if (settledProjectId !== take.projectId || projectStore.value?.loading) {
        return false;
    }
    const rootIdentity = captureProjectRootIdentity();
    function stillOwnsRoot(): boolean {
        return (
            captureProjectRootIdentity() === rootIdentity &&
            (getSettledProjectId() ?? null) === take.projectId &&
            !projectStore.value?.loading
        );
    }

    const decoded = await readRecoveredRecordingPcm(take);
    if (!decoded || !stillOwnsRoot()) {
        return false;
    }

    const startBeat = Math.max(0, Number.isFinite(take.startBeat) ? take.startBeat : 0);
    const tempoChanges = tempoMapStore.value?.changes ?? [];
    const defaultTempo = getTransportState()?.tempo ?? DEFAULT_TEMPO_BPM;
    const endBeat = Math.max(
        startBeat + 1,
        beatAtSecondsFromAnchor(tempoChanges, startBeat, decoded.buffer.duration, defaultTempo)
    );

    const bufferId = `rec-${crypto.randomUUID()}`;
    const takeHold = openCachedAudioBufferHold();
    takeHold.retain(bufferId);
    cacheAudioBuffer({ buffer: decoded.buffer, bufferId });

    let committed = false;
    try {
        const existingTrack = getTrackStoreState()?.tracks.find(
            (track) => track.id === take.trackId && track.kind === 'audio'
        );
        if (existingTrack) {
            const recoveredClip: Parameters<typeof commitRecoveredAudioRecording>[0] = {
                id: `clip-${crypto.randomUUID()}`,
                trackId: existingTrack.id,
                name: RECOVERED_CLIP_NAME,
                startBeat,
                endBeat,
                type: 'audio',
                audioBufferId: bufferId,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: existingTrack.color,
                locked: false,
                muted: true,
                audioOffsetBeats: 0,
                loopEnabled: false,
                stretchMode: 'off',
            };
            const outcome = await commitRecoveredAudioRecording(recoveredClip, endBeat, stillOwnsRoot, {
                crashedTake: true,
            });
            committed = outcome === undefined;
        } else {
            committed = await commitOnNewAudioTrack({
                take,
                bufferId,
                startBeat,
                endBeat,
                stillOwnsRoot,
            });
        }
        if (committed) {
            await discardRecoverableRecording(take.takeId);
            removeTakeFromStore(take.takeId);
        }
        return committed;
    } finally {
        takeHold.release();
    }
}
