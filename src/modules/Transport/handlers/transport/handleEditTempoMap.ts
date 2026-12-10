import { createHandler } from '#/utils/createHandler';

import { markTempoProjectWrite } from '../../useCases/markTempoProjectWrite';

import { TEMPO_CAPTURE_BLOCKED_REASON } from './handleSetTempo';
import {
    capturedTempoMapReplay,
    isTempoMapEditCapture,
    isTempoMapEditNoop,
    isTempoMapEditSessionEntry,
    materializeTempoMapEdit,
    tempoMapSourcesApply,
    writeTempoMapEdit,
} from './tempoMapAudioSourceEdit';

export function createEditTempoMapHandler(isCaptureActive: () => boolean) {
    return createHandler<'editTempoMap'>({
        previewExecution: 'isolated-project',
        requiresAbortCompensation: false,
        canReportConflict: true,
        batchExecution: 'singleton',
        undoable: true,
        materializeCommandArgumentsAt: 'admission',
        materializeCommandArguments: materializeTempoMapEdit,
        validateSessionActionArguments: isTempoMapEditCapture,
        validateSessionEntry: isTempoMapEditSessionEntry,
        isNoop: isTempoMapEditNoop,
        validate: (action, context) => {
            // An edit that leaves the map as it is captures no replay. On its own it stays the silent no-op
            // it always was, so committing an unchanged value warns nobody; a batch still refuses it.
            if (context.dispatchedAlone === true && isTempoMapEditNoop(action)) {
                return true;
            }
            const replay = capturedTempoMapReplay(action, 'apply');
            return replay !== null && tempoMapSourcesApply(replay.payload);
        },
        execute: (action, context) => {
            const replay = capturedTempoMapReplay(action, 'apply');
            if (!replay) {
                return { status: 'conflict' };
            }
            if (isCaptureActive()) {
                return { status: 'conflict', blocked: true, reason: TEMPO_CAPTURE_BLOCKED_REASON };
            }
            const result = writeTempoMapEdit(replay.payload, context);
            if (result.status === 'conflict') {
                return result;
            }
            return { ...result, afterCommit: markTempoProjectWrite, afterAmbiguousCommit: markTempoProjectWrite };
        },
        describe: (action) => ({
            label: `${action.payload.edit.type[0]!.toUpperCase()}${action.payload.edit.type.slice(1)} tempo map`,
            inverseAction: capturedTempoMapReplay(action, 'restore'),
            redoAction: capturedTempoMapReplay(action, 'apply') ?? undefined,
        }),
    });
}

export const handleEditTempoMap = createEditTempoMapHandler(() => false);
