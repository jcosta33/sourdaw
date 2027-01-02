import { pinnedProjectBackups } from './pinnedProjectBackups';

/** Release one reference-counted pin on a project backup so pruning can reclaim it. */
export function releaseProjectBackupPin(backupId: string): void {
    pinnedProjectBackups.release(backupId);
}
