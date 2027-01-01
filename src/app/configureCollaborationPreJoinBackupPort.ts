import { configurePreJoinBackupPort } from '#/modules/Collaboration/ports';
import { createProjectBackup, openProjectBackupAsCopy, releaseProjectBackupPin } from '#/modules/Project/useCases';

type PreJoinBackupSkipReason = 'load-failed' | 'no-project' | 'loading' | 'recording' | 'unchanged' | 'superseded';

const PRE_JOIN_BACKUP_SKIP_REASONS: Record<PreJoinBackupSkipReason, string> = {
    recording: 'recording was in progress',
    loading: 'the project was still loading',
    'no-project': 'no project was open',
    'load-failed': 'the project failed to load',
    superseded: 'the project changed while saving the snapshot',
    unchanged: 'no previous snapshot could be reused',
};

/**
 * Collaboration needs pre-join backup capture and copy opening without importing
 * Project directly; the composition root fills that port here.
 */
export function configureCollaborationPreJoinBackupPort(): void {
    configurePreJoinBackupPort({
        capturePreJoinBackup: async () => {
            const result = await createProjectBackup({
                reuseIfUnchanged: true,
                pinFromAutoPrune: true,
                notifyOnFailure: false,
            });
            if (result.status === 'created') {
                return {
                    status: 'captured',
                    backupId: result.backup.backupId,
                    capturedAt: result.backup.createdAt,
                };
            }
            if (result.status === 'failed') {
                return { status: 'unavailable', reason: result.message };
            }
            return { status: 'unavailable', reason: PRE_JOIN_BACKUP_SKIP_REASONS[result.reason] };
        },
        openPreJoinBackupAsCopy: ({ backupId, copyLabel }) => openProjectBackupAsCopy(backupId, { copyLabel }),
        releasePreJoinBackupPin: (backupId) => {
            releaseProjectBackupPin(backupId);
        },
    });
}
