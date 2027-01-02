import { logger } from '#/infra/logger/appLogger';
import { ensureAudioEngineInitialized } from '#/modules/AudioEngine/useCases';
import { ensureTrackStrips } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';

import { pausedProjectDirectoryWrites } from './helpers/pausedProjectDirectoryWrites';
import { pendingStartupFolderBinding } from './helpers/pendingStartupFolderBinding';
import { runProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { loadProject } from './loadProject';

type OpenStartupBrowserCopyResult =
    | { status: 'opened' }
    | { status: 'unavailable'; message: string }
    | { status: 'failed'; message: string };

function formatOpenedBrowserCopyMessage(folderName: string): string {
    const trimmed = folderName.trim();
    if (trimmed.length > 0) {
        return `Opened the browser copy. Project folder “${trimmed}” could not be reached — saves stay in this browser and nothing is written to the folder until it is reconnected.`;
    }
    return 'Opened the browser copy. The project folder could not be reached — saves stay in this browser and nothing is written to the folder until it is reconnected.';
}

/**
 * Open the usable browser CRDT copy when the project's startup folder cannot be accessed,
 * pausing folder writes for the session without clearing durable folder bookmarks.
 */
export async function openStartupBrowserCopy(): Promise<OpenStartupBrowserCopyResult> {
    const failure = projectLoadFailureStore.value;
    if (!failure?.startupFolder?.hasUsableBrowserCopy || !failure.projectId) {
        return {
            status: 'unavailable',
            message: 'No usable browser copy is available for this project.',
        };
    }

    const { projectId } = failure;
    const { folderName } = failure.startupFolder;
    pausedProjectDirectoryWrites.pause(projectId, folderName);

    let loaded = false;
    try {
        loaded = await loadProject({
            bootDirectoryMode: 'browser-copy',
            transaction: runProjectLoadTransaction(),
        });
    } catch (error) {
        logger.warn('[openStartupBrowserCopy] Failed to open browser copy:', error);
        pausedProjectDirectoryWrites.resume(projectId);
        return {
            status: 'failed',
            message: 'Could not open the copy kept in this browser. Reload to try again.',
        };
    }

    if (!loaded) {
        pausedProjectDirectoryWrites.resume(projectId);
        return {
            status: 'failed',
            message: 'Could not open the copy kept in this browser. Reload to try again.',
        };
    }

    pendingStartupFolderBinding.clear();
    notifyUser(formatOpenedBrowserCopyMessage(folderName), 'warning');

    try {
        await ensureAudioEngineInitialized();
        ensureTrackStrips();
    } catch (error) {
        logger.warn('[openStartupBrowserCopy] Incoming audio graph restoration failed:', error);
    }

    return { status: 'opened' };
}
