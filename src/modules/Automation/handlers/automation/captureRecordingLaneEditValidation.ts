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

type FinishEdit = (points: readonly AutomationPointSnapshot[]) => HandlerCommitValidation | undefined;

export function captureRecordingLaneEditValidation(
    laneId: string,
    context: HandlerValidationContext | undefined,
    conflict: string
): FinishEdit | undefined {
    if (context === undefined || context.actions.length !== 1 || context.executionMode === 'isolated-preview') {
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
    const before = structuredClone(lane.points);
    const comp = structuredClone(lane.writePassComp ?? null);
    const linkedLaneId = lane.linkedLaneId;
    const rootIdentity = captureProjectRootIdentity();
    const root = getCrdtDoc('root');
    const raw = root && findRawAutomationLane(root, laneId);
    const laneObjectId = raw && getObjectId(raw);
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
        if (valuesEqual(before, points)) {
            return undefined;
        }
        const after = structuredClone(points);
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
