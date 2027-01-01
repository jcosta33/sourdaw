import { getObjectId } from '@automerge/automerge';

import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { getAutomationStoreState } from '../getAutomationStoreState';

import { findFollowerLaneRefusal } from './findFollowerLaneRefusal';

type RemovePointAction = Extract<AppAction, { type: 'removeAutomationPoint' }>;
const CHANGED_WARNING = 'The automation lane changed while its point removal was waiting.';

function readLaneObjectId(laneId: string) {
    const root = getCrdtDoc('root');
    const lane = root && findRawAutomationLane(root, laneId);
    return lane && getObjectId(lane);
}

function buildUniqueIdRemovals(
    laneId: string,
    points: readonly AutomationPointSnapshot[],
    expectedPoints: readonly AutomationPointSnapshot[]
): RemovePointAction[] | null {
    if (expectedPoints.length <= 1) {
        return null;
    }
    const ids = new Set<string>();
    const actions: RemovePointAction[] = [];
    for (const expected of expectedPoints) {
        if (typeof expected.id !== 'string' || expected.id.length === 0 || ids.has(expected.id)) {
            return null;
        }
        const pointIndex = points.findIndex((point) => point.id === expected.id);
        if (pointIndex < 0) {
            return null;
        }
        ids.add(expected.id);
        actions.push({
            type: 'removeAutomationPoint',
            payload: { laneId, pointIndex, pointId: expected.id, expectedPoint: expected },
        });
    }
    return actions;
}

function beatGroupMatches(laneId: string, beat: number, expectedPoints: readonly AutomationPointSnapshot[]): boolean {
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    const pointsAtBeat = lane?.points.filter((point) => point.beat === beat) ?? [];
    return (
        pointsAtBeat.length === expectedPoints.length &&
        expectedPoints.every((expected, index) => valuesEqual(pointsAtBeat[index], expected))
    );
}

function findPointRemovalRefusal(
    laneId: string,
    rootIdentity: string,
    laneObjectId: unknown,
    expectedBeatGroup: readonly AutomationPointSnapshot[] | null
): string | null {
    if (
        typeof laneObjectId !== 'string' ||
        captureProjectRootIdentity() !== rootIdentity ||
        readLaneObjectId(laneId) !== laneObjectId
    ) {
        return CHANGED_WARNING;
    }
    const firstExpected = expectedBeatGroup?.[0];
    if (
        expectedBeatGroup !== null &&
        firstExpected !== undefined &&
        !beatGroupMatches(laneId, firstExpected.beat, expectedBeatGroup)
    ) {
        return CHANGED_WARNING;
    }
    return findFollowerLaneRefusal(laneId, 'edit');
}

export async function removeAutomationPointAtBeat(
    laneId: string,
    expectedPointsInput: AutomationPointSnapshot | readonly AutomationPointSnapshot[],
    onCommitted: () => void
): Promise<void> {
    const expectedPoints = Array.isArray(expectedPointsInput) ? expectedPointsInput : [expectedPointsInput];
    const firstExpected = expectedPoints[0];
    if (!firstExpected) {
        return;
    }
    const rootIdentity = captureProjectRootIdentity();
    const laneObjectId = readLaneObjectId(laneId);
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    const firstIndex = lane?.points.findIndex((point) => point.beat === firstExpected.beat) ?? -1;
    let batchActions: RemovePointAction[] | null = null;
    if (lane) {
        batchActions = buildUniqueIdRemovals(laneId, lane.points, expectedPoints);
    }
    let expectedBeatGroup: readonly AutomationPointSnapshot[] | null = null;
    if (expectedPoints.length > 1 && batchActions === null) {
        expectedBeatGroup = expectedPoints;
    }
    if (firstIndex < 0 || (expectedBeatGroup !== null && !beatGroupMatches(laneId, firstExpected.beat, expectedBeatGroup))) {
        notifyUser(CHANGED_WARNING, 'warning');
        return;
    }
    function findPreExecuteRefusal(): string | null {
        return findPointRemovalRefusal(laneId, rootIdentity, laneObjectId, expectedBeatGroup);
    }

    function findCommitRefusal(): string | null {
        return findPointRemovalRefusal(laneId, rootIdentity, laneObjectId, null);
    }

    if (batchActions !== null) {
        await executeUserAppActionBatch(batchActions, {
            skipUndo: true,
            skipMacroRecording: true,
            authorizeFirstHandler: findPreExecuteRefusal,
            onCommitted: () => onCommitted(),
        });
        return;
    }

    await executeUserAppAction(
        { type: 'removeAutomationPoint', payload: { laneId, pointIndex: firstIndex, expectedPoint: firstExpected } },
        {
            skipUndo: true,
            skipMacroRecording: true,
            authorizeFirstHandler: findPreExecuteRefusal,
            shouldCommit: () => {
                const refusal = findCommitRefusal();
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
