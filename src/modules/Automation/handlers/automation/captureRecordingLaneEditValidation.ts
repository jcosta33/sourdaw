import { getObjectId } from '@automerge/automerge';

import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type HandlerCommitValidation, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { is_exact_automation_point } from '../../stores/automationStore';
import { readAutomationWritePassComp } from '../../stores/readAutomationWritePassComp';
import { captureGainRecordingHistoryBoundary } from '../../useCases/automationRecording/captureGainRecordingHistoryBoundary';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import { projectLaneForTransform } from './automationTransformUndo';

type FinishEdit = (points: readonly AutomationPointSnapshot[]) => HandlerCommitValidation | undefined;

function readLaneObjectId(laneId: string) {
    const root = getCrdtDoc('root');
    const lane = root && findRawAutomationLane(root, laneId);
    return lane && getObjectId(lane);
}

function projectRemovalGroup(laneId: string, context: HandlerValidationContext) {
    const pointIds = new Set<string>();
    for (const action of context.actions) {
        if (
            action.type !== 'removeAutomationPoint' ||
            action.payload.laneId !== laneId ||
            action.payload.pointId === undefined ||
            pointIds.has(action.payload.pointId)
        ) {
            return undefined;
        }
        pointIds.add(action.payload.pointId);
    }
    const projected = projectLaneForTransform(laneId, { ...context, actionIndex: context.actions.length });
    return projected.projectable ? projected.lane?.points : undefined;
}

export function captureRecordingLaneEditValidation(
    laneId: string,
    context: HandlerValidationContext | undefined,
    conflict: string
): FinishEdit | undefined {
    if (context === undefined || context.executionMode === 'isolated-preview') {
        return undefined;
    }
    if (context.recordedRedo !== undefined || context.replaysRecordedHistory === true) {
        return undefined;
    }
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
        return undefined;
    }
    const completeRecording = captureGainRecordingHistoryBoundary(lane);
    if (completeRecording === undefined) {
        return undefined;
    }
    let groupedPoints: readonly AutomationPointSnapshot[] | undefined;
    if (context.actions.length > 1) {
        groupedPoints = projectRemovalGroup(laneId, context);
        if (groupedPoints === undefined) {
            return undefined;
        }
    }
    const before = structuredClone(lane.points);
    const comp = structuredClone(lane.writePassComp ?? null);
    const linkedLaneId = lane.linkedLaneId;
    const rootIdentity = captureProjectRootIdentity();
    const laneObjectId = readLaneObjectId(laneId);
    function check(document: Readonly<Record<string, unknown>>, points: readonly AutomationPointSnapshot[]) {
        const current = findRawAutomationLane(document, laneId);
        if (
            !current ||
            typeof laneObjectId !== 'string' ||
            captureProjectRootIdentity() !== rootIdentity ||
            getObjectId(current) !== laneObjectId ||
            current.linkedLaneId !== linkedLaneId ||
            !valuesEqual(current.points, points) ||
            !valuesEqual(readAutomationWritePassComp(current, is_exact_automation_point) ?? null, comp)
        ) {
            return conflict;
        }
        return null;
    }
    return (points) => {
        const afterPoints = groupedPoints ?? points;
        if (valuesEqual(before, afterPoints)) {
            return undefined;
        }
        const after = structuredClone(afterPoints);
        return {
            documentId: 'root',
            beforeCommit: () => {
                const current = getCrdtDoc('root');
                return current ? check(current, before) : conflict;
            },
            beforeMutation: (document) => check(document, before),
            validateDocument: (document) => check(document, after),
            afterPublication: () => {
                const current = getCrdtDoc('root');
                if (current && check(current, after) === null) {
                    completeRecording();
                }
            },
            release: () => undefined,
        };
    };
}
