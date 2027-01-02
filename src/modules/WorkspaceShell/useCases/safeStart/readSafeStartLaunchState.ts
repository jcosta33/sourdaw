import { logger } from '#/infra/logger/appLogger';

import { type SafeStartPromptState } from '../../models/SafeStartPrompt';
import { safeStartDesktop } from '../../repositories/safeStartDesktop';

import { consumeBootShiftHeld } from './consumeBootShiftHeld';

/** Read any persisted crash marker or launch-time safe-start request and combine with Shift-at-boot. */
export async function readSafeStartLaunchState(): Promise<SafeStartPromptState | null> {
    const shiftHeld = consumeBootShiftHeld();
    const desktop = safeStartDesktop();
    if (!desktop) {
        return shiftHeld ? { reason: 'user-requested', loadingPlugins: [] } : null;
    }
    try {
        const state = await desktop.getLaunchState();
        if (state.crashMarker !== null) {
            return {
                reason: 'crash',
                ...(state.crashMarker.projectId !== undefined ? { projectId: state.crashMarker.projectId } : {}),
                ...(state.crashMarker.projectName !== undefined ? { projectName: state.crashMarker.projectName } : {}),
                loadingPlugins: state.crashMarker.loadingPlugins,
            };
        }
        if (state.requestedByLaunch || shiftHeld) {
            return { reason: 'user-requested', loadingPlugins: [] };
        }
        return null;
    } catch (error) {
        logger.warn('Failed to read safe-start launch state:', error);
        return shiftHeld ? { reason: 'user-requested', loadingPlugins: [] } : null;
    }
}
