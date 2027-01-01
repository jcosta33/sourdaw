import { logger } from '#/infra/logger/appLogger';
import { commitRecording, discardRecording } from '#/modules/Arrangement/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { recoveredRecordingsScanState } from '../../stores/recoveredRecordingsStore';

import { formatPartialRecordingNotice } from './formatPartialRecordingNotice';
import { verifyPartialBufferDurable } from './verifyPartialBufferDurable';

import type { startAudioRecording } from '#/modules/AudioEngine/useCases';

type PartialReason = Extract<Parameters<Parameters<typeof startAudioRecording>[1]>[0], { kind: 'partial' }>['reason'];

type CommitPartialManualTakeInput = {
    recordedClip: Parameters<typeof commitRecording>[0];
    captureEvidence: Parameters<typeof commitRecording>[1];
    bufferId: string;
    reason: PartialReason;
    endBeat: number;
    durationSeconds: number;
    stillOwnsCaptureRoot: () => boolean;
    finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
};

async function handlePartialManualCommitFailure(
    error: unknown,
    input: CommitPartialManualTakeInput
): Promise<'refused' | undefined> {
    const { recordedClip, reason, endBeat, durationSeconds, stillOwnsCaptureRoot, finalizeTempFile } = input;
    logger.error(new Error('Partial recording commit failed', { cause: error }));
    if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
        await finalizeTempFile('preserve-for-recovery');
        notifyUser(
            'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
            'warning'
        );
        return 'refused';
    }
    if (stillOwnsCaptureRoot()) {
        discardRecording(recordedClip.id);
    }
    await finalizeTempFile('preserve-for-recovery');
    void recoveredRecordingsScanState.requestSilentScan?.();
    notifyUser(
        formatPartialRecordingNotice({
            reason,
            endBeat,
            durationSeconds,
            mode: 'manual',
            storageOutcome: 'preserved-temp',
        }),
        'error'
    );
    return undefined;
}

/**
 * Commit a partial manual recording and verify project-storage durability before
 * retiring the OPFS temp file; preserve it for recovery if storage fails.
 */
export async function commitPartialManualTake(input: CommitPartialManualTakeInput): Promise<void | 'refused'> {
    const {
        recordedClip,
        captureEvidence,
        bufferId,
        reason,
        endBeat,
        durationSeconds,
        stillOwnsCaptureRoot,
        finalizeTempFile,
    } = input;
    await Promise.resolve();
    if (!stillOwnsCaptureRoot()) {
        await finalizeTempFile('preserve-for-recovery');
        notifyUser(
            'Recording stopped — the project switched branches while the take was finishing, so it was not kept.',
            'warning'
        );
        return 'refused';
    }

    try {
        await commitRecording(recordedClip, captureEvidence, { shouldExecute: stillOwnsCaptureRoot });
    } catch (error: unknown) {
        return handlePartialManualCommitFailure(error, input);
    }

    const durable = await verifyPartialBufferDurable(bufferId, 'Partial recording');
    if (durable) {
        await finalizeTempFile('committed');
        notifyUser(
            formatPartialRecordingNotice({
                reason,
                endBeat,
                durationSeconds,
                mode: 'manual',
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
            mode: 'manual',
            storageOutcome: 'preserved-temp',
        }),
        'error'
    );
    return undefined;
}
