import { trackStore } from '#/modules/Arrangement/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { captureHostedTouchRecordingLane } from './captureHostedTouchRecordingLane';
import { captureTouchAutomationRecordingAuthority } from './captureTouchAutomationRecordingAuthority';
import { pendingHostedTouchRecordings, type HostedTouchRecordingClaim } from './pendingHostedTouchRecordings';
import { retireRecordingSession } from './retireRecordingSession';
import { withheldTouchTerminals } from './withheldTouchTerminalState';

type Operation = { phase: 'sample'; value: number; beat: number; loopWraps: number } | { phase: 'release' | 'cancel' };

async function dispatch(claim: HostedTouchRecordingClaim, operation: Operation): Promise<boolean> {
    const { trackId, parameterId, laneId, recordingKey, lanePin, authority, isCurrent } = claim;
    if (operation.phase !== 'cancel' && !isCurrent()) {
        return false;
    }
    const receiptId = pendingHostedTouchRecordings.nextReceipt++;
    const dispatchId = crypto.randomUUID();
    const request = {
        ...operation,
        dispatchId,
        trackId,
        parameterId,
        laneId,
        recordingKey,
        lanePin,
        authority,
        isCurrent,
        consumed: false,
    };
    pendingHostedTouchRecordings.requests.set(receiptId, request);
    let committed = false;
    try {
        await executeAppAction(
            { type: 'recordHostedParameterTouch', payload: { receiptId, trackId, parameterId, laneId } },
            {
                undoEntryId: dispatchId,
                skipUndo: true,
                skipMacroRecording: true,
                onCommitted: () => {
                    committed = true;
                    if (operation.phase === 'release') {
                        withheldTouchTerminals.delete(authority.owner);
                        retireRecordingSession(recordingKey);
                    }
                },
                shouldExecute: () => operation.phase === 'cancel' || isCurrent(),
                shouldCommit: () => operation.phase === 'cancel' || isCurrent(),
            }
        );
        return request.consumed && committed;
    } finally {
        pendingHostedTouchRecordings.requests.delete(receiptId);
    }
}

export function createHostedTouchAutomationRecording(
    trackId: string,
    parameterId: string,
    laneId: string,
    nativeIsCurrent: () => boolean
) {
    const lanePin = captureHostedTouchRecordingLane(trackId, parameterId, laneId);
    if (!lanePin) {
        return undefined;
    }
    const recordingKey = `hosted-touch:${crypto.randomUUID()}`;
    const authority = captureTouchAutomationRecordingAuthority(trackId, parameterId, recordingKey);
    const isLaneEligible = lanePin.isEligible;
    let closed = false;
    let terminalStarted = false;
    function isCurrent(): boolean {
        return (
            !closed &&
            withheldTouchTerminals.get(authority.owner)?.phase !== 'withdrawn' &&
            isLaneEligible() &&
            nativeIsCurrent() &&
            transportStore.value?.isPlaying === true &&
            trackStore.value?.tracks.find((candidate) => candidate.id === trackId)?.automationMode === 'touch'
        );
    }

    const claim = { trackId, parameterId, laneId, recordingKey, lanePin, authority, isCurrent };
    return {
        sample: (value: number, beat: number, loopWraps: number) => {
            if (terminalStarted) {
                return Promise.resolve(false);
            }
            return dispatch(claim, { phase: 'sample', value, beat, loopWraps });
        },
        release: async () => {
            if (closed || terminalStarted) {
                return false;
            }
            terminalStarted = true;
            withheldTouchTerminals.set(authority.owner, { key: recordingKey, phase: 'withheld' });
            const committed = await dispatch(claim, { phase: 'release' });
            if (committed) {
                closed = true;
            }
            return committed;
        },
        retire: lanePin.retire,
        discard: async () => {
            try {
                return await dispatch(claim, { phase: 'cancel' });
            } finally {
                authority.discard();
                retireRecordingSession(recordingKey);
                lanePin.dispose();
                withheldTouchTerminals.delete(authority.owner);
                closed = true;
            }
        },
    };
}
