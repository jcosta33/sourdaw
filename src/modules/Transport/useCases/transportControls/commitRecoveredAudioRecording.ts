import { logger } from '#/infra/logger/appLogger';
import {
    commitRecording,
    discardRecording,
    getTrackStoreState,
    prepareRecoveredRecording,
} from '#/modules/Arrangement/useCases';
import { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { recoveredRecordingsScanState } from '../../stores/recoveredRecordingsStore';

import { formatPartialRecordingNotice } from './formatPartialRecordingNotice';
import { recordingLifecycle } from './recordingLifecycle';
import { verifyPartialBufferDurable } from './verifyPartialBufferDurable';

import type { startAudioRecording } from '#/modules/AudioEngine/useCases';

export type CrashedRecordingCommitOutcome = 'committed' | 'not-durable' | 'track-missing' | 'refused' | 'failed';

type PartialReason = Extract<Parameters<Parameters<typeof startAudioRecording>[1]>[0], { kind: 'partial' }>['reason'];

type PartialRecoveryOptions = {
    finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
    reason: PartialReason;
    mode: 'manual' | 'punch';
    durationSeconds: number;
};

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

function classifyCommitError(error: unknown, partial?: PartialRecoveryOptions): 'refused' | 'failed' {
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
    if (partial) {
        notifyUser(
            formatPartialRecordingNotice({
                reason: partial.reason,
                endBeat: null,
                durationSeconds: partial.durationSeconds,
                mode: partial.mode,
                storageOutcome: 'preserved-temp',
            }),
            'error'
        );
        return 'failed';
    }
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
    shouldExecute?: () => boolean,
    partial?: PartialRecoveryOptions
): Promise<void | 'refused'> {
    const closing: Promise<void | 'refused'> = commitRecording(recovered, undefined, { shouldExecute })
        .then(async () => {
            if (!partial) {
                notifyUser(
                    'Audio kept as a muted recording. Align it before playback, then save your project.',
                    'warning'
                );
                await retainRecoveredPcm(bufferId);
                return undefined;
            }
            const durable = await verifyPartialBufferDurable(bufferId, 'Partial recovered recording');
            if (durable) {
                await partial.finalizeTempFile('committed');
                const baseNotice = formatPartialRecordingNotice({
                    reason: partial.reason,
                    endBeat: null,
                    durationSeconds: partial.durationSeconds,
                    mode: partial.mode,
                    storageOutcome: 'saved',
                });
                notifyUser(`${baseNotice} It was placed as a muted recording — align it before playback.`, 'warning');
                return undefined;
            }
            await partial.finalizeTempFile('preserve-for-recovery');
            void recoveredRecordingsScanState.requestSilentScan?.();
            notifyUser(
                formatPartialRecordingNotice({
                    reason: partial.reason,
                    endBeat: null,
                    durationSeconds: partial.durationSeconds,
                    mode: partial.mode,
                    storageOutcome: 'preserved-temp',
                }),
                'error'
            );
            return undefined;
        })
        .catch(async (error: unknown) => {
            const outcome = classifyCommitError(error, partial);
            if (partial) {
                if (outcome === 'failed' && shouldExecute?.() !== false) {
                    discardRecording(recovered.id);
                }
                await partial.finalizeTempFile('preserve-for-recovery');
                if (outcome !== 'refused') {
                    void recoveredRecordingsScanState.requestSilentScan?.();
                }
            }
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
    shouldExecute: (() => boolean) | undefined,
    options: { partial: PartialRecoveryOptions }
): Promise<void | 'refused'>;
export function commitRecoveredAudioRecording(
    clip: Parameters<typeof prepareRecoveredRecording>[0],
    endBeat: number,
    shouldExecute?: () => boolean,
    options?: { crashedTake?: boolean; partial?: PartialRecoveryOptions }
): Promise<void | 'refused' | CrashedRecordingCommitOutcome> {
    if (shouldExecute?.() === false) {
        if (options?.partial) {
            notifyUser(
                'Recording stopped — the project switched branches while the take was finishing, so it was not kept.',
                'warning'
            );
            return options.partial.finalizeTempFile('preserve-for-recovery').then(() => 'refused' as const);
        }
        return Promise.resolve('refused');
    }
    if (options?.crashedTake) {
        return commitCrashedTake(clip, shouldExecute);
    }
    const recovered = prepareRecoveredRecording(clip, endBeat);
    if (!recovered || !recovered.audioBufferId) {
        if (options?.partial) {
            const { partial } = options;
            notifyUser(
                formatPartialRecordingNotice({
                    reason: partial.reason,
                    endBeat: null,
                    durationSeconds: partial.durationSeconds,
                    mode: partial.mode,
                    storageOutcome: 'preserved-temp',
                }),
                'error'
            );
            return partial.finalizeTempFile('preserve-for-recovery').then(() => {
                void recoveredRecordingsScanState.requestSilentScan?.();
                return undefined;
            });
        }
        return Promise.resolve();
    }
    return commitProvisionalTake(recovered, recovered.audioBufferId, shouldExecute, options?.partial);
}
