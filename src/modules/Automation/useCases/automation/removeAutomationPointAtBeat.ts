import { getObjectId } from '@automerge/automerge';

import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { getAutomationStoreState } from '../getAutomationStoreState';

import { findFollowerLaneRefusal } from './findFollowerLaneRefusal';

function readLaneObjectId(laneId: string) {
    const root = getCrdtDoc('root');
    const lane = root && findRawAutomationLane(root, laneId);
    return lane && getObjectId(lane);
}

export async function removeAutomationPointAtBeat(
    laneId: string,
    expectedPoint: AutomationPointSnapshot,
    onCommitted: () => void
): Promise<void> {
    const rootIdentity = captureProjectRootIdentity();
    const laneObjectId = readLaneObjectId(laneId);
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    const pointIndex = lane?.points.findIndex((point) => point.beat === expectedPoint.beat) ?? -1;
    const changed = 'The automation lane changed while its point removal was waiting.';
    if (pointIndex < 0) {
        notifyUser(changed, 'warning');
        return;
    }
    function findRefusal(): string | null {
        if (
            typeof laneObjectId !== 'string' ||
            captureProjectRootIdentity() !== rootIdentity ||
            readLaneObjectId(laneId) !== laneObjectId
        ) {
            return changed;
        }
        return findFollowerLaneRefusal(laneId, 'edit');
    }
    await executeUserAppAction(
        { type: 'removeAutomationPoint', payload: { laneId, pointIndex, expectedPoint } },
        {
            skipUndo: true,
            skipMacroRecording: true,
            authorizeFirstHandler: findRefusal,
            shouldCommit: () => {
                const refusal = findRefusal();
                if (refusal === null) {
                    return true;
                }
                notifyUser(refusal, 'warning');
                return false;
            },
            onCommitted,
        }
    );
}
