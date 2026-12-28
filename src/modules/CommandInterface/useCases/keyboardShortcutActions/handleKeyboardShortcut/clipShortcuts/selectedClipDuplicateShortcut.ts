import { clipSelectionStore } from '#/modules/Arrangement/stores';
import { executeUndoableDuplicateTimeRange } from '#/modules/Arrangement/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import type { AppAction } from '#/utils/handlerContract';

import { enqueueClipDuplicate } from '../../clipShortcuts/enqueueClipDuplicate';

function duplicateTimeRange(startBeat: number, endBeat: number): void {
    const transaction = executeUndoableDuplicateTimeRange(startBeat, endBeat);
    if (!transaction) {
        return;
    }
    pushUndoEntry('Duplicate Time Range', transaction.undo, transaction.redo, {
        restoresBufferIds: transaction.restoresBufferIds,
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
