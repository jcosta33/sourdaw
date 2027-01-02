import { logger } from '#/infra/logger/appLogger';
import { ensureAudioEngineInitialized } from '#/modules/AudioEngine/useCases';
import { ensureTrackStrips } from '#/modules/Transport/useCases';

import { projectDirectoryBinding } from '../../repositories/project/projectDirectoryBinding';
import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';

import { getNewerProjectVersionMessage } from './helpers/getNewerProjectVersionMessage';
import { isNewerProjectVersionError } from './helpers/isNewerProjectVersionError';
import { pendingStartupFolderBinding } from './helpers/pendingStartupFolderBinding';
import { runProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { loadProject } from './loadProject';

type ReconnectStartupProjectFolderResult =
    | { status: 'opened' }
    | { status: 'permission-denied'; message: string }
    | { status: 'failed'; message: string };

/**
 * Re-request readwrite permission on the failed startup folder handle inside the user's
 * gesture turn and reopen the project through `loadProject`.
 */
export async function reconnectStartupProjectFolder(): Promise<ReconnectStartupProjectFolderResult> {
    let targetBinding = pendingStartupFolderBinding.get();
    if (targetBinding) {
        let permission: PermissionState = 'denied';
        try {
            permission = await targetBinding.root.requestPermission({ mode: 'readwrite' });
        } catch {
            permission = 'denied';
        }
        if (permission !== 'granted') {
            return {
                status: 'permission-denied',
                message:
                    'Folder access was not granted. Click Reconnect folder to try again, or open the copy kept in this browser.',
            };
        }
    } else {
        targetBinding = await projectDirectoryBinding.loadProjectDirectoryBinding('last');
        if (!targetBinding) {
            return {
                status: 'failed',
                message: 'The saved project folder link is no longer available.',
            };
        }
    }

    const previousFailure = projectLoadFailureStore.value;
    try {
        const loaded = await loadProject({
            bootDirectoryPermissionMode: 'readwrite',
            requireBootDirectory: true,
            expectedBootProjectId: targetBinding.projectId,
            transaction: runProjectLoadTransaction(),
        });
        if (loaded) {
            try {
                await ensureAudioEngineInitialized();
                ensureTrackStrips();
            } catch (error) {
                logger.warn('[reconnectStartupProjectFolder] Incoming audio graph restoration failed:', error);
            }
            return { status: 'opened' };
        }
        const currentFailure = projectLoadFailureStore.value;
        const message =
            currentFailure && currentFailure !== previousFailure
                ? currentFailure.message
                : 'The saved project folder link is no longer available.';
        return { status: 'failed', message };
    } catch (error) {
        if (isNewerProjectVersionError(error)) {
            return { status: 'failed', message: getNewerProjectVersionMessage() };
        }
        logger.warn('[reconnectStartupProjectFolder] Reconnecting startup project folder failed:', error);
        return {
            status: 'failed',
            message: 'Could not reconnect the project folder. Reload to try again.',
        };
    }
}
