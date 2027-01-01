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

async function retainNewTrackAudioDurability(bufferId: string): Promise<boolean> {
    try {
        const receipt = await ensureCachedAudioBuffersDurable([bufferId]);
        if (receipt.status !== 'durable') {
            throw new Error(`Recovered audio persistence ${receipt.status}`);
        }
        try {
            if (!receipt.isCurrent()) {
                throw new Error('Recovered audio persistence was superseded');
            }
            return true;
        } finally {
            receipt.release();
        }
    } catch (error: unknown) {
        logger.error(new Error('Recovered audio could not be made durable', { cause: error }));
        notifyUser(
            'The muted recording is still in this project, but its audio could not be saved. Keep the project open and try saving again.',
            'error'
        );
        return false;
    }
}

function buildRecoveredClip(input: {
    trackId: string;
    color: string;
    bufferId: string;
    startBeat: number;
    endBeat: number;
}): Parameters<typeof commitRecoveredAudioRecording>[0] {
    return {
        id: `clip-${crypto.randomUUID()}`,
        trackId: input.trackId,
        name: RECOVERED_CLIP_NAME,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        type: 'audio',
        audioBufferId: input.bufferId,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: input.color,
        locked: false,
        muted: true,
        audioOffsetBeats: 0,
        loopEnabled: false,
        stretchMode: 'off',
    };
}

async function commitOnNewAudioTrack(input: {
    take: RecoverableRecordingTakeItem;
    bufferId: string;
    startBeat: number;
    endBeat: number;
    stillOwnsRoot: () => boolean;
}): Promise<boolean> {
    const { take, bufferId, startBeat, endBeat, stillOwnsRoot } = input;
    const newTrack = createTrack({ name: take.trackName || 'Recovered Audio', kind: 'audio' });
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
        if (result.status === 'committed' || result.status === 'committed-with-warning') {
            notifyUser('Audio kept as a muted recording. Align it before playback, then save your project.', 'warning');
            return await retainNewTrackAudioDurability(bufferId);
        }
        if (result.status === 'ambiguous') {
            await retainNewTrackAudioDurability(bufferId);
            notifyUser(
                'The recovered recording may have been added to the project. Check the timeline before discarding the backup.',
                'warning'
            );
            return false;
        }
        notifyUser(
            'The recovered audio could not be added to this project. Keep the project open and try saving again.',
            'error'
        );
        return false;
    } catch (error: unknown) {
        logger.error(new Error('Recovered recording could not be added to a new track', { cause: error }));
        notifyUser(
            'The recovered audio could not be added to this project. Keep the project open and try saving again.',
            'error'
        );
        return false;
    }
}

async function commitToExistingAudioTrack(input: {
    take: RecoverableRecordingTakeItem;
    trackId: string;
    trackColor: string;
    bufferId: string;
    startBeat: number;
    endBeat: number;
    stillOwnsRoot: () => boolean;
}): Promise<boolean> {
    const recoveredClip = buildRecoveredClip({
        trackId: input.trackId,
        color: input.trackColor,
        bufferId: input.bufferId,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
    });
    const outcome = await commitRecoveredAudioRecording(recoveredClip, input.endBeat, input.stillOwnsRoot, {
        crashedTake: true,
    });
    if (outcome === 'committed') {
        return true;
    }
    if (outcome !== 'track-missing' || !input.stillOwnsRoot()) {
        return false;
    }
    notifyUser('The original track was removed; recovering onto a new audio track.', 'info');
    return commitOnNewAudioTrack({
        take: input.take,
        bufferId: input.bufferId,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        stillOwnsRoot: input.stillOwnsRoot,
    });
}

function computeRecoveryBeatSpan(
    rawStartBeat: number,
    durationSeconds: number
): { startBeat: number; endBeat: number } {
    const startBeat = Math.max(0, Number.isFinite(rawStartBeat) ? rawStartBeat : 0);
    const endBeat = Math.max(
        startBeat + 1,
        beatAtSecondsFromAnchor(
            tempoMapStore.value?.changes ?? [],
            startBeat,
            durationSeconds,
            getTransportState()?.tempo ?? DEFAULT_TEMPO_BPM
        )
    );
    return { startBeat, endBeat };
}

function removeTakeFromStore(takeId: string): void {
    recoveredRecordingsStore.update((current) =>
        current ? { ...current, takes: current.takes.filter((item) => item.takeId !== takeId) } : current
    );
}

/**
 * Decode a crash-recovered OPFS take, commit it as a muted clip (creating a
 * new audio track when its original track is absent), and discard the OPFS
 * temp artifacts only once both the project commit and durability succeed.
 */
export async function recoverCrashedRecording(takeId: string): Promise<boolean> {
    const take = recoveredRecordingsStore.value?.takes.find((item) => item.takeId === takeId);
    if (!take || (getSettledProjectId() ?? null) !== take.projectId || projectStore.value?.loading) {
        return false;
    }
    const expectedProjectId = take.projectId;
    const rootIdentity = captureProjectRootIdentity();
    function stillOwnsRoot(): boolean {
        return (
            captureProjectRootIdentity() === rootIdentity &&
            (getSettledProjectId() ?? null) === expectedProjectId &&
            !projectStore.value?.loading
        );
    }

    const decoded = await readRecoveredRecordingPcm(take);
    if (!decoded) {
        notifyUser('This unfinished recording is unavailable or currently in use in another tab.', 'warning');
        return false;
    }
    if (!stillOwnsRoot()) {
        notifyUser(
            'The project changed while loading the unfinished recording; it was kept for later recovery.',
            'warning'
        );
        return false;
    }

    const { startBeat, endBeat } = computeRecoveryBeatSpan(take.startBeat, decoded.buffer.duration);

    const bufferId = `rec-${crypto.randomUUID()}`;
    const takeHold = openCachedAudioBufferHold();
    takeHold.retain(bufferId);

    try {
        cacheAudioBuffer({ buffer: decoded.buffer, bufferId });
        const existingTrack = getTrackStoreState()?.tracks.find(
            (track) => track.id === take.trackId && track.kind === 'audio'
        );
        let committed: boolean;
        if (existingTrack) {
            committed = await commitToExistingAudioTrack({
                take,
                trackId: existingTrack.id,
                trackColor: existingTrack.color,
                bufferId,
                startBeat,
                endBeat,
                stillOwnsRoot,
            });
        } else {
            committed = await commitOnNewAudioTrack({ take, bufferId, startBeat, endBeat, stillOwnsRoot });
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
