const pinCounts = new Map<string, number>();

/**
 * Reference-counted pin tracker that protects backups needed for active
 * collaboration pre-join recovery from automatic rolling-window pruning.
 */
export const pinnedProjectBackups = {
    pin(backupId: string): void {
        pinCounts.set(backupId, (pinCounts.get(backupId) ?? 0) + 1);
    },
    release(backupId: string): void {
        const current = pinCounts.get(backupId);
        if (current === undefined) {
            return;
        }
        if (current <= 1) {
            pinCounts.delete(backupId);
            return;
        }
        pinCounts.set(backupId, current - 1);
    },
    isPinned(backupId: string): boolean {
        return (pinCounts.get(backupId) ?? 0) > 0;
    },
};
