import { logger } from '#/infra/logger/appLogger';
import { commitRecording, discardRecording } from '#/modules/Arrangement/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { recoveredRecordingsScanState } from '../../stores/recoveredRecordingsStore';
import { formatPartialRecordingNotice } from '../transportControls/formatPartialRecordingNotice';
import { verifyPartialBufferDurable } from '../transportControls/verifyPartialBufferDurable';

import type { startAudioRecording } from '#/modules/AudioEngine/useCases';

type PartialReason = Extract<Parameters<Parameters<typeof startAudioRecording>[1]>[0], { kind: 'partial' }>['reason'];

type CommitPartialPunchedTakeInput = {
    recordedClip: Parameters<typeof commitRecording>[0];
    captureEvidence: Parameters<typeof commitRecording>[1];
    bufferId: string;
    reason: PartialReason;
    endBeat: number;
    durationSeconds: number;
    ownsCapture: () => boolean;
    finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
};

async function handlePartialPunchCommitFailure(
    error: unknown,
    input: CommitPartialPunchedTakeInput
): Promise<void | 'refused'> {
    const { recordedClip, reason, endBeat, durationSeconds, ownsCapture, finalizeTempFile } = input;
    if (error instanceof Error && error.name === 'RecordingCommitOwnershipRefusal') {
        await finalizeTempFile('preserve-for-recovery');
        notifyUser('Recording changed while it was finishing; your current edit was kept.', 'warning');
        return 'refused';
    }
    if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
        await finalizeTempFile('preserve-for-recovery');
        notifyUser('Punch-in recording stopped — the take was not kept on this branch.', 'warning');
        return 'refused';
    }
    logger.error(new Error('Partial punch-in recording commit failed', { cause: error }));
    if (ownsCapture()) {
        discardRecording(recordedClip.id);
        await finalizeTempFile('preserve-for-recovery');
        void recoveredRecordingsScanState.requestSilentScan?.();
        notifyUser(
            formatPartialRecordingNotice({
                reason,
                endBeat,
                durationSeconds,
                mode: 'punch',
                storageOutcome: 'preserved-temp',
            }),
            'error'
        );
        return undefined;
    }
    await finalizeTempFile('preserve-for-recovery');
    notifyUser('Punch-in recording failed — the take was not kept on this branch.', 'error');
    return undefined;
}

/**
 * Commit a partial punch-in recording and verify project-storage durability
 * before retiring the OPFS temp file; preserve it for recovery if storage fails.
 */
export async function commitPartialPunchedTake(input: CommitPartialPunchedTakeInput): Promise<void | 'refused'> {
    const { recordedClip, captureEvidence, bufferId, reason, endBeat, durationSeconds, ownsCapture, finalizeTempFile } =
        input;
    if (!ownsCapture()) {
        await finalizeTempFile('preserve-for-recovery');
        notifyUser('Punch-in recording stopped — the take was not kept on this branch.', 'warning');
        return 'refused';
    }
    try {
        await commitRecording(recordedClip, captureEvidence, { shouldExecute: ownsCapture });
    } catch (error: unknown) {
        return handlePartialPunchCommitFailure(error, input);
    }

    const durable = await verifyPartialBufferDurable(bufferId, 'Partial punch-in recording');
    if (durable) {
        await finalizeTempFile('committed');
        notifyUser(
            formatPartialRecordingNotice({
                reason,
                endBeat,
                durationSeconds,
                mode: 'punch',
                storageOutcome: 'saved',
            }),
            'warning'
        );
        return undefined;
    }

    await finalizeTempFile('preserve-for-recovery');
    void recoveredRecordingsScanState.requestSilentScan?.();
    notifyUser(
        formatPartialRecordingNotice({
            reason,
            endBeat,
            durationSeconds,
            mode: 'punch',
            storageOutcome: 'preserved-temp',
        }),
        'error'
    );
    return undefined;
}
