import { logger } from '#/infra/logger/appLogger';
import { commitRecording, discardRecording } from '#/modules/Arrangement/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

function handleManualRecordingCommitFailure(
    error: unknown,
    recordedClipId: string,
    stillOwnsCaptureRoot: () => boolean
): 'refused' | undefined {
    logger.error(new Error('Recording commit failed', { cause: error }));
    if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
        notifyUser(
            'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
            'warning'
        );
        return 'refused';
    }
    // A commit can reject after the root was replaced. Its cleanup must not
    // discard the successor's same-id clip.
    if (stillOwnsCaptureRoot()) {
        discardRecording(recordedClipId);
        notifyUser('Recording failed — the take was discarded. Try recording again.', 'error');
    } else {
        notifyUser('Recording failed — the take was not kept on this branch.', 'error');
    }
    return undefined;
}

/** Commits a completed take on a later turn, refusing it when a fork replaced the root first. */
export function commitManualTake(
    recordedClip: Parameters<typeof commitRecording>[0],
    captureEvidence: Parameters<typeof commitRecording>[1],
    stillOwnsCaptureRoot: () => boolean
): Promise<void | 'refused'> {
    function commitOwnedTake() {
        return commitRecording(recordedClip, captureEvidence, { shouldExecute: stillOwnsCaptureRoot }).catch(
            (error: unknown) => handleManualRecordingCommitFailure(error, recordedClip.id, stillOwnsCaptureRoot)
        );
    }
    return Promise.resolve().then(() => {
        // A fork can replace the root after the terminal queues this
        // continuation but before commitRecording places its takes.
        if (!stillOwnsCaptureRoot()) {
            notifyUser(
                'Recording stopped — the project switched branches while the take was finishing, so it was not kept.',
                'warning'
            );
            return 'refused' as const;
        }
        return commitOwnedTake();
    });
}
