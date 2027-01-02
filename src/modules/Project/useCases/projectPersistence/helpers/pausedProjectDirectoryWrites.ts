const pausedFolders = new Map<string, string>();

/**
 * Session-scoped pause for automatic/normal saves to a project's remembered folder
 * while keeping durable IndexedDB folder bookmarks intact until the user reconnects
 * or selects another folder.
 */
export const pausedProjectDirectoryWrites = {
    pause(projectId: string, folderName: string): void {
        pausedFolders.set(projectId, folderName);
    },
    resume(projectId: string): void {
        pausedFolders.delete(projectId);
    },
    isPaused(projectId: string): boolean {
        return pausedFolders.has(projectId);
    },
    getPausedFolderName(projectId: string): string {
        return pausedFolders.get(projectId) ?? '';
    },
    clear(): void {
        pausedFolders.clear();
    },
};
