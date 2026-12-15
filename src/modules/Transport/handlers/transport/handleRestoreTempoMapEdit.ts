import { createHandler } from '#/utils/createHandler';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { markTempoProjectWrite } from '../../useCases/markTempoProjectWrite';

import { TEMPO_CAPTURE_BLOCKED_REASON } from './handleSetTempo';
import { isTempoMapRestore, tempoMapSourcesApply, writeTempoMapEdit } from './tempoMapAudioSourceEdit';

export function createRestoreTempoMapEditHandler(isCaptureActive: () => boolean) {
    return createHandler<'restoreTempoMapEdit'>({
        previewExecution: 'isolated-project',
        requiresAbortCompensation: false,
        canReportConflict: true,
        batchExecution: 'singleton',
        undoable: false,
        validateMaterializedCommandArguments: isTempoMapRestore,
        validateSessionActionArguments: isTempoMapRestore,
        canReapplyAfterDivergence: (action) => isTempoMapRestore(action.payload),
        validate: (action) => isTempoMapRestore(action.payload) && tempoMapSourcesApply(action.payload),
        execute: (action, context) => {
            if (!isTempoMapRestore(action.payload)) {
                return { status: 'conflict' };
            }
            if (isCaptureActive()) {
                if (context?.executionMode !== 'isolated-preview') {
                    notifyUser(TEMPO_CAPTURE_BLOCKED_REASON, 'warning');
                }
                return { status: 'conflict', blocked: true, reason: TEMPO_CAPTURE_BLOCKED_REASON };
            }
            const result = writeTempoMapEdit(action.payload, context);
            if (result.status === 'conflict') {
                return result;
            }
            return { ...result, afterCommit: markTempoProjectWrite, afterAmbiguousCommit: markTempoProjectWrite };
        },
        describe: () => ({ label: 'Restore tempo-map edit', inverseAction: null }),
    });
}

export const handleRestoreTempoMapEdit = createRestoreTempoMapEditHandler(() => false);
