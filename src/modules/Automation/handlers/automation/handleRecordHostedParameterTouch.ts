import { createHandler } from '#/utils/createHandler';

import { pendingAutoMatch } from '../../useCases/automationRecording/autoMatchState';
import { captureAutomationRecordingRollback } from '../../useCases/automationRecording/captureAutomationRecordingRollback';
import { makeKey } from '../../useCases/automationRecording/makeKey';
import { pendingHostedTouchRecordings } from '../../useCases/automationRecording/pendingHostedTouchRecordings';
import { recordAutomationSample } from '../../useCases/automationRecording/recordAutomationSample';

export const handleRecordHostedParameterTouch = createHandler<'recordHostedParameterTouch'>({
    prepareAbort: (action) => {
        const restoreRecording = captureAutomationRecordingRollback();
        const key = makeKey(action.payload.trackId, action.payload.parameterId);
        const previous = pendingAutoMatch.get(key);
        let snapshot: typeof previous;
        if (previous) {
            snapshot = { releasedValue: previous.releasedValue, startedAtSeconds: previous.startedAtSeconds };
        }
        return () => {
            restoreRecording();
            if (snapshot) {
                pendingAutoMatch.set(key, {
                    releasedValue: snapshot.releasedValue,
                    startedAtSeconds: snapshot.startedAtSeconds,
                });
            } else {
                pendingAutoMatch.delete(key);
            }
        };
    },
    execute: (action, context) => {
        const request = pendingHostedTouchRecordings.requests.get(action.payload.receiptId);
        if (
            !request ||
            request.consumed ||
            request.dispatchId !== context?.undoEntryId ||
            request.trackId !== action.payload.trackId ||
            request.parameterId !== action.payload.parameterId ||
            request.laneId !== action.payload.laneId ||
            (request.phase !== 'cancel' && !request.isCurrent())
        ) {
            return { status: 'no-write' };
        }
        pendingHostedTouchRecordings.requests.delete(action.payload.receiptId);
        request.consumed = true;
        if (request.phase === 'sample') {
            recordAutomationSample({
                trackId: request.trackId,
                parameterId: request.parameterId,
                value: request.value,
                beat: request.beat,
                recordingOwner: request.authority.owner,
                nativeLoopWraps: request.loopWraps,
                producer: { key: request.recordingKey, lanePin: request.lanePin },
            });
        } else if (request.phase === 'release') {
            request.authority.release();
        } else {
            request.authority.discard();
        }
        return { status: 'written' };
    },
    describe: () => ({ label: 'Record plugin Touch automation' }),
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    undoable: false,
});
