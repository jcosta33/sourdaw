import { logger } from '#/infra/logger/appLogger';
import { ensureAudioEngineInitialized } from '#/modules/AudioEngine/useCases';
import { ensureTrackStrips } from '#/modules/Transport/useCases';

import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';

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
    const pendingBinding = pendingStartupFolderBinding.get();
    if (pendingBinding) {
        let permission: PermissionState = 'denied';
        try {
            permission = await pendingBinding.root.requestPermission({ mode: 'readwrite' });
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
    }

    try {
        const loaded = await loadProject({
            bootDirectoryPermissionMode: 'readwrite',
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
        return {
            status: 'failed',
            message: currentFailure?.message ?? 'Could not reconnect the project folder. Reload to try again.',
        };
    } catch (error) {
        logger.warn('[reconnectStartupProjectFolder] Reconnecting startup project folder failed:', error);
        return {
            status: 'failed',
            message: 'Could not reconnect the project folder. Reload to try again.',
        };
    }
}
