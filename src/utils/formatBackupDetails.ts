/** Format a backup timestamp as a human-readable date and time. */
export function formatBackupTimestamp(createdAt: number): string {
    return new Date(createdAt).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
    });
}

/** Format a backup byte count in B, KB, or MB. */
export function formatBackupSize(byteLength: number): string {
    if (byteLength < 1024) {
        return `${String(byteLength)} B`;
    }
    if (byteLength < 1024 * 1024) {
        return `${(byteLength / 1024).toFixed(1)} KB`;
    }
    return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
}

/** Format where a backup copy is stored for display in recovery and backup UI. */
export function formatBackupStorageLocation(storageLocation: 'browser' | 'folder'): string {
    return storageLocation === 'folder' ? 'Project folder' : 'Browser storage';
}
