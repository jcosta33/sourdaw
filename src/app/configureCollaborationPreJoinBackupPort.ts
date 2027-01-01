import { configurePreJoinBackupPort } from '#/modules/Collaboration/ports';
import { createProjectBackup, openProjectBackupAsCopy, releaseProjectBackupPin } from '#/modules/Project/useCases';

function formatPreJoinBackupSkipReason(
    reason: 'load-failed' | 'no-project' | 'loading' | 'recording' | 'unchanged' | 'superseded'
): string {
    switch (reason) {
        case 'recording':
            return 'recording was in progress';
        case 'loading':
            return 'the project was still loading';
        case 'no-project':
            return 'no project was open';
        case 'load-failed':
            return 'the project failed to load';
        case 'superseded':
            return 'the project changed while saving the snapshot';
        case 'unchanged':
            return 'no previous snapshot could be reused';
    }
}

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
            return { status: 'unavailable', reason: formatPreJoinBackupSkipReason(result.reason) };
        },
        openPreJoinBackupAsCopy: ({ backupId, copyLabel }) => openProjectBackupAsCopy(backupId, { copyLabel }),
        releasePreJoinBackupPin: (backupId) => {
            releaseProjectBackupPin(backupId);
        },
    });
}
