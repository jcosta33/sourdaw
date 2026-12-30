import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { isAutomationWritePassComp } from '../../services/isAutomationWritePassComp';
import { is_exact_automation_point } from '../../stores/automationStore';
import { readAutomationWritePassComp } from '../../stores/readAutomationWritePassComp';
import { restoreAutomationLanePoints } from '../../useCases/automation/restoreAutomationLanePoints';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import { automationPointSnapshotsMatch as pointsMatch } from './automationPointSnapshotsMatch';
import { isRecordedAutomationPassSessionEntry } from './validateAutomationSessionEntries';
import {
    isRestorableAutomationPointSet as isRestorablePointSet,
    isRestoreAutomationLanePointsPayload,
} from './validateRangeWriteSessionEntries';

type RestorePayload = Extract<AppAction, { type: 'restoreAutomationLanePoints' }>['payload'];
type RestorablePayload = RestorePayload & {
    points: AutomationPoint[];
    comp?: { expected: AutomationWritePassComp | null; replacement: AutomationWritePassComp | null };
};

function isRestorablePayload(payload: RestorePayload): payload is RestorablePayload {
    return (
        isRestoreAutomationLanePointsPayload(payload, true) &&
        typeof payload.laneId === 'string' &&
        payload.laneId.length > 0 &&
        isRestorablePointSet(payload.points) &&
        (!Object.hasOwn(payload, 'expectedPoints') ||
            (payload.expectedPoints !== undefined && isRestorablePointSet(payload.expectedPoints))) &&
        (payload.comp === undefined || (
            payload.expectedPoints !== undefined &&
            (payload.comp.expected === null || isAutomationWritePassComp(payload.comp.expected, is_exact_automation_point)) &&
            (payload.comp.replacement === null || isAutomationWritePassComp(payload.comp.replacement, is_exact_automation_point))
        ))
    );
}

export const handleRestoreAutomationLanePoints = createHandler<'restoreAutomationLanePoints'>({
    validate: (action) => isRestorablePayload(action.payload),
    execute: (action) => {
        const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
        if (!isRestorablePayload(action.payload)) {
            return { status: 'conflict' };
        }
        if (action.payload.expectedPoints && (!lane || !pointsMatch(lane.points, action.payload.expectedPoints))) {
            return { status: 'conflict' };
        }
        if (!lane) {
            return { status: 'no-write' };
        }
        const { comp, laneId } = action.payload;
        if (comp === undefined) {
            restoreAutomationLanePoints(laneId, action.payload.points);
            return { status: 'written' };
        }
        const conflict = 'The recorded automation passes changed before replay.';
        const check = (document: Readonly<Record<string, unknown>>, points: readonly AutomationPointSnapshot[], state: AutomationWritePassComp | null) => {
            const rawLane = findRawAutomationLane(document, laneId);
            return rawLane && isRestorablePointSet(rawLane.points) && pointsMatch(rawLane.points, points) &&
                valuesEqual(readAutomationWritePassComp(rawLane, is_exact_automation_point) ?? null, state) ? null : conflict;
        };
        const root = getCrdtDoc('root');
        const expected = action.payload.expectedPoints;
        if (!root || !expected || !valuesEqual(lane.writePassComp ?? null, comp.expected) || check(root, expected, comp.expected)) {
            return { status: 'conflict', reason: conflict };
        }
        restoreAutomationLanePoints(laneId, action.payload.points, comp.replacement);
        return {
            status: 'written',
            commitValidation: {
                documentId: 'root',
                beforeCommit: () => {
                    const current = getCrdtDoc('root');
                    return current ? check(current, expected, comp.expected) : conflict;
                },
                beforeMutation: (document) => check(document, expected, comp.expected),
                validateDocument: (document) => check(document, action.payload.points, comp.replacement),
                release: () => undefined,
            },
        };
    },
    isNoop: (action) => {
        if (!isRestorablePayload(action.payload)) {
            return false;
        }
        const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
        if (action.payload.expectedPoints && (!lane || !pointsMatch(lane.points, action.payload.expectedPoints))) {
            return false;
        }
        if (action.payload.comp && !valuesEqual(lane?.writePassComp ?? null, action.payload.comp.expected)) {
            return false;
        }
        return !lane || (pointsMatch(lane.points, action.payload.points) &&
            (action.payload.comp === undefined || valuesEqual(lane.writePassComp ?? null, action.payload.comp.replacement)));
    },
    // The restore writes only while the lane still holds exactly the points it expects, so an
    // inverse that names them can be reapplied inside an atomic batch without overwriting an edit.
    canReapplyAfterDivergence: (action) =>
        isRestorablePayload(action.payload) && Object.hasOwn(action.payload, 'expectedPoints'),
    describe: () => ({ label: 'Restore automation points' }),
    validateSessionActionArguments: (payload) => isRestoreAutomationLanePointsPayload(payload, true),
    // A recorded automation pass is the one entry this inverse begins; see its validator.
    validateSessionEntry: isRecordedAutomationPassSessionEntry,
    canReportConflict: true,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
