import { logger } from '#/infra/logger/appLogger';

import { panLawState } from '../engineAccess/panLawState';

import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';

/**
 * Forward the active project pan law to the running native live graph session,
 * with `smoothed: true` so live changes glide over 5 ms without clicks.
 */
export function forwardPanLawToNativeLiveGraphSession(): void {
    void queueOnNativeLiveGraphSession(async (): Promise<void> => {
        const backend = nativeLiveGraphSession.backend;
        if (!backend) {
            return;
        }
        await backend.apply({
            schemaVersion: 1,
            commands: [{ kind: 'set-pan-law', panLawDb: panLawState.panLawDb, smoothed: true }],
        });
    }).catch((error: unknown) => {
        logger.debug('Failed to forward pan law to native live graph session', { error });
    });
}
