import { logger } from '#/infra/logger/appLogger';
import { clipSelectionStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { enqueueClipDuplicate } from './enqueueClipDuplicate';

import type { AppAction } from '#/utils/handlerContract';

function duplicateTimeRange(startBeat: number, endBeat: number): void {
    void Promise.resolve(
        executeUserAppAction({
            type: 'duplicateTimeRange',
            payload: { startBeat, endBeat },
        })
    ).catch((error: unknown) => {
        logger.error(new Error('Keyboard shortcut duplicate time range failed', { cause: error }));
    });
}

export const selectedClipDuplicateShortcut = {
    apply(appAction: AppAction): boolean {
        // Handle dynamic payloads
        if (appAction.type === 'duplicateClip' && appAction.payload.clipId === 'selected') {
            // R-B4: if marquee selection exists, duplicate the time range forward (Cmd+D)
            const marq = clipSelectionStore.value?.marqueeSelection;
            if (marq && marq.endBeat > marq.startBeat) {
                duplicateTimeRange(marq.startBeat, marq.endBeat);
                return true;
            }

            void enqueueClipDuplicate('duplicateClip');
            return true;
        }
        if (appAction.type === 'duplicateClipToNextBar' && appAction.payload.clipId === 'selected') {
            void enqueueClipDuplicate('duplicateClipToNextBar');
            return true;
        }
        return false;
    },
    duplicateTimeRange,
};
