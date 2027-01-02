import { type ProjectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';

let pendingBinding: ProjectDirectoryBinding | null = null;

/**
 * Holds the last failed startup directory binding in memory so Reconnect folder
 * can call `requestPermission` synchronously inside the user's click turn.
 */
export const pendingStartupFolderBinding = {
    set(binding: ProjectDirectoryBinding): void {
        pendingBinding = binding;
    },
    get(): ProjectDirectoryBinding | null {
        return pendingBinding;
    },
    clear(): void {
        pendingBinding = null;
    },
};
