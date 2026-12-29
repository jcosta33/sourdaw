import { trackStore } from '#/modules/Arrangement/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { automationStore } from '../../stores/automationStore';

import { captureTouchAutomationRecordingAuthority } from './captureTouchAutomationRecordingAuthority';
import { makeKey } from './makeKey';
import { pendingHostedTouchRecordings, type HostedTouchRecordingClaim } from './pendingHostedTouchRecordings';
import { withheldTouchTerminals } from './withheldTouchTerminalState';

type Operation = { phase: 'sample'; value: number; beat: number; loopWraps: number } | { phase: 'release' | 'cancel' };

async function dispatch(claim: HostedTouchRecordingClaim, operation: Operation): Promise<boolean> {
    const { trackId, parameterId, laneId, authority, isCurrent } = claim;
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
    nativeIsCurrent: () => boolean
) {
    const root = captureProjectRootIdentity();
    const lane = automationStore.value?.lanes.find(
        (candidate) => candidate.trackId === trackId && candidate.parameterId === parameterId
    );
    if (!root || !lane) {
        return undefined;
    }
    const laneId = lane.id;
    const authority = captureTouchAutomationRecordingAuthority(trackId, parameterId);
    let closed = false;
    let terminalStarted = false;
    function ownsRecordingTarget(): boolean {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        return (
            track?.automationMode === 'touch' &&
            !track.frozen &&
            automationStore.value?.lanes.some(
                (candidate) =>
                    candidate.id === laneId && candidate.trackId === trackId && candidate.parameterId === parameterId
            ) === true
        );
    }
    function isCurrent(): boolean {
        return (
            !closed &&
            withheldTouchTerminals.get(authority.owner)?.phase !== 'withdrawn' &&
            captureProjectRootIdentity() === root &&
            nativeIsCurrent() &&
            transportStore.value?.isPlaying === true &&
            ownsRecordingTarget()
        );
    }

    const claim = { trackId, parameterId, laneId, authority, isCurrent };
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
            withheldTouchTerminals.set(authority.owner, {
                key: makeKey(trackId, parameterId),
                phase: 'withheld',
            });
            const committed = await dispatch(claim, { phase: 'release' });
            if (committed) {
                closed = true;
            }
            return committed;
        },
        discard: async () => {
            try {
                return await dispatch(claim, { phase: 'cancel' });
            } finally {
                authority.discard();
                withheldTouchTerminals.delete(authority.owner);
                closed = true;
            }
        },
    };
}
