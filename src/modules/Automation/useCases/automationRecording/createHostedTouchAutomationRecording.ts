import { trackStore } from '#/modules/Arrangement/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { automationStore } from '../../stores/automationStore';

import { captureTouchAutomationRecordingAuthority } from './captureTouchAutomationRecordingAuthority';
import { findEnabledTrackAutomationLane } from './findEnabledTrackAutomationLane';
import { pendingHostedTouchRecordings, type HostedTouchRecordingClaim } from './pendingHostedTouchRecordings';
import { retireRecordingSession } from './retireRecordingSession';
import { recordingLifecycle, withheldTouchTerminals } from './withheldTouchTerminalState';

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
    const root = captureProjectRootIdentity();
    if (!root || !findEnabledTrackAutomationLane(trackId, parameterId, laneId)) {
        return undefined;
    }
    const recordingKey = `hosted-touch:${crypto.randomUUID()}`;
    const authority = captureTouchAutomationRecordingAuthority(trackId, parameterId, recordingKey);
    const generation = recordingLifecycle.generation;
    let closed = false;
    let eligible = true;
    let terminalStarted = false;
    function isEligible(): boolean {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        if (
            captureProjectRootIdentity() !== root ||
            recordingLifecycle.generation !== generation ||
            !track ||
            track.disabled ||
            track.frozen ||
            !findEnabledTrackAutomationLane(trackId, parameterId, laneId)
        ) {
            eligible = false;
        }
        return eligible;
    }
    const subscriptions = [automationStore.subscribe(isEligible), trackStore.subscribe(isEligible)];
    const lanePin = {
        laneId,
        isEligible,
        dispose: () => {
            for (const unsubscribe of subscriptions) {
                unsubscribe();
            }
        },
    };
    function isCurrent(): boolean {
        return (
            !closed &&
            withheldTouchTerminals.get(authority.owner)?.phase !== 'withdrawn' &&
            isEligible() &&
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
        retire: () => {
            eligible = false;
        },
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
