import { logger } from '#/infra/logger/appLogger';
import { commitRecording, getTrackStoreState, prepareRecoveredRecording } from '#/modules/Arrangement/useCases';
import { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { recordingLifecycle } from './recordingLifecycle';

export type CrashedRecordingCommitOutcome = 'committed' | 'not-durable' | 'track-missing' | 'refused' | 'failed';

async function retainRecoveredPcm(bufferId: string): Promise<boolean> {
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
        // The semantic entry already exists. A storage failure must never flow
        // through a capture-failure handler and discard this clip or its PCM.
        logger.error(new Error('Recovered audio could not be made durable', { cause: error }));
        notifyUser(
            'The muted recording is still in this project, but its audio could not be saved. Keep the project open and try saving again.',
            'error'
        );
        return false;
    }
}

function classifyCommitError(error: unknown): 'refused' | 'failed' {
    if (error instanceof Error && error.name === 'RecordingCommitOwnershipRefusal') {
        notifyUser('Recording changed while it was finishing; your current edit was kept.', 'warning');
        return 'refused';
    }
    if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
        notifyUser(
            'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
            'warning'
        );
        return 'refused';
    }
    logger.error(new Error('Recovered recording could not be committed', { cause: error }));
    notifyUser(
        'The recovered audio could not be added to this project. Keep the project open and try saving again.',
        'error'
    );
    return 'failed';
}

async function commitCrashedTake(
    clip: Parameters<typeof commitRecording>[0],
    shouldExecute?: () => boolean
): Promise<CrashedRecordingCommitOutcome> {
    if (!clip.audioBufferId) {
        return 'failed';
    }
    const bufferId = clip.audioBufferId;
    try {
        await commitRecording(clip, undefined, { shouldExecute });
    } catch (error: unknown) {
        return classifyCommitError(error);
    }
    const landed =
        getTrackStoreState()
            ?.tracks.find((track) => track.id === clip.trackId)
            ?.clips.some((candidate) => candidate.id === clip.id) === true;
    if (!landed) {
        return 'track-missing';
    }
    notifyUser('Audio kept as a muted recording. Align it before playback, then save your project.', 'warning');
    const durable = await retainRecoveredPcm(bufferId);
    return durable ? 'committed' : 'not-durable';
}

function commitProvisionalTake(
    recovered: Parameters<typeof commitRecording>[0],
    bufferId: string,
    shouldExecute?: () => boolean
): Promise<void | 'refused'> {
    const closing: Promise<void | 'refused'> = commitRecording(recovered, undefined, { shouldExecute })
        .then(async () => {
            notifyUser('Audio kept as a muted recording. Align it before playback, then save your project.', 'warning');
            await retainRecoveredPcm(bufferId);
            return undefined;
        })
        .catch((error: unknown) => {
            const outcome = classifyCommitError(error);
            return outcome === 'refused' ? ('refused' as const) : undefined;
        });
    recordingLifecycle.trackCommit(closing);
    return closing;
}

/** A finite terminal outcome; this says kept, never already saved. */
export function commitRecoveredAudioRecording(
    clip: Parameters<typeof prepareRecoveredRecording>[0],
    endBeat: number,
    shouldExecute?: () => boolean
): Promise<void | 'refused'>;
export function commitRecoveredAudioRecording(
    clip: Parameters<typeof prepareRecoveredRecording>[0],
    endBeat: number,
    shouldExecute: (() => boolean) | undefined,
    options: { crashedTake: true }
): Promise<CrashedRecordingCommitOutcome>;
export function commitRecoveredAudioRecording(
    clip: Parameters<typeof prepareRecoveredRecording>[0],
    endBeat: number,
    shouldExecute?: () => boolean,
    options?: { crashedTake?: boolean }
): Promise<void | 'refused' | CrashedRecordingCommitOutcome> {
    if (shouldExecute?.() === false) {
        return Promise.resolve('refused');
    }
    if (options?.crashedTake) {
        return commitCrashedTake(clip, shouldExecute);
    }
    const recovered = prepareRecoveredRecording(clip, endBeat);
    if (!recovered || !recovered.audioBufferId) {
        return Promise.resolve();
    }
    return commitProvisionalTake(recovered, recovered.audioBufferId, shouldExecute);
}
