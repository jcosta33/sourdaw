import { getObjectId } from '@automerge/automerge';

import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { gainToDb } from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type HandlerMaterializationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { isAutomationWritePassComp } from '../../services/isAutomationWritePassComp';
import { is_exact_automation_point } from '../../stores/automationStore';
import { readAutomationWritePassComp } from '../../stores/readAutomationWritePassComp';
import { automationParameterUnavailableReasonPort } from '../../useCases/automation/automationParameterRangeDependencies';
import { findFollowerLaneRefusal } from '../../useCases/automation/findFollowerLaneRefusal';
import { getAutomationLaneCeiling } from '../../useCases/automation/getAutomationLaneCeiling';
import { restoreAutomationLanePoints } from '../../useCases/automation/restoreAutomationLanePoints';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import {
    type InsertAutomationLanePoints,
    type InsertionCapture,
    type InsertionOwner,
    isCapturedLaneInsertion,
    isInsertionOwner,
    isLaneInsertion,
    isLaneInsertionSessionEntry,
    planLaneInsertion,
} from './automationLaneInsertionCapture';
import { automationPointSnapshotsMatch as pointsMatch } from './automationPointSnapshotsMatch';
import { isRestorableAutomationPointSet } from './validateRangeWriteSessionEntries';

const ROOT_DOCUMENT = 'root';
// The command kernel clones materialized arguments. Authenticate the original
// replay object at that seam, then retain the installed root for its clone.
const replayInverses = new WeakSet<InsertAutomationLanePoints>();
type PreparedAuthority = {
    rootIdentity: string;
    isCurrent: (() => boolean) | undefined;
    recordedReplay: boolean;
};
const preparedAuthorities = new WeakMap<InsertAutomationLanePoints, PreparedAuthority>();
const preparedRefusals = new WeakMap<InsertAutomationLanePoints, string>();

function hasOwner(lane: Readonly<Record<string, unknown>>, owner: InsertionOwner): boolean {
    return lane.trackId === owner.trackId && lane.parameterId === owner.parameterId && lane.clipId === owner.clipId;
}

function matchesLane(
    lane: Readonly<Record<string, unknown>>,
    owner: InsertionOwner,
    capture: InsertionCapture,
    points: readonly AutomationPointSnapshot[],
    side: 'before' | 'after' = 'before'
): boolean {
    return (
        hasOwner(lane, owner) &&
        lane.minValue === capture.minValue &&
        lane.maxValue === capture.maxValue &&
        lane.linkedLaneId === undefined &&
        isRestorableAutomationPointSet(lane.points) &&
        pointsMatch(lane.points, points) &&
        (capture.comp === undefined || valuesEqual(readAutomationWritePassComp(lane, is_exact_automation_point), capture.comp[side]))
    );
}

function canReplay(action: InsertAutomationLanePoints, context: HandlerMaterializationContext | undefined): boolean {
    if (context?.undoEntryId === undefined) {
        return false;
    }
    const requested = context.actions[context.actionIndex];
    if (requested?.type !== action.type) {
        return false;
    }
    if (action.payload.direction === 'undo') {
        return replayInverses.has(requested);
    }
    return canReplayRedo(action, context.recordedRedo);
}

function canReplayRedo(
    action: InsertAutomationLanePoints,
    redo: HandlerMaterializationContext['recordedRedo']
): boolean {
    const inverse = redo?.inverseAction;
    return (
        redo?.isCurrent() === true &&
        inverse?.type === action.type &&
        replayInverses.has(inverse) &&
        valuesEqual(inverse.payload, { ...action.payload, direction: 'undo' })
    );
}

function rememberPreparedAuthority(
    action: InsertAutomationLanePoints,
    context?: HandlerMaterializationContext,
    recordedReplay = false
): void {
    preparedAuthorities.set(action, {
        rootIdentity: captureProjectRootIdentity(),
        isCurrent: context?.recordedRedo?.isCurrent,
        recordedReplay,
    });
}

function readWritableLane(laneId: string, owner: InsertionOwner) {
    const root = getCrdtDoc(ROOT_DOCUMENT);
    const rawLane = root ? findRawAutomationLane(root, laneId) : undefined;
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    const laneObjectId = rawLane && getObjectId(rawLane);
    if (!lane || !rawLane || !laneObjectId || lane.linkedLaneId !== undefined || !hasOwner(lane, owner)) {
        return undefined;
    }
    return { lane, rawLane, laneObjectId };
}

function materializeInsertion(action: InsertAutomationLanePoints, context?: HandlerMaterializationContext): void {
    const payload = action.payload;
    if (Object.hasOwn(payload, 'capture') || Object.hasOwn(payload, 'direction')) {
        if (canReplay(action, context) && isCapturedLaneInsertion(payload)) {
            rememberPreparedAuthority(action, context, true);
        }
        return;
    }
    if (
        !isLaneInsertion(payload.insertion) ||
        !isInsertionOwner(payload.owner) ||
        (context !== undefined && context.actions.length !== 1)
    ) {
        return;
    }

    const { owner } = payload;
    const source = readWritableLane(payload.laneId, owner);
    if (!source) {
        return;
    }
    const { lane, rawLane, laneObjectId } = source;
    const { minValue, maxValue } = lane;
    const before = structuredClone(lane.points);
    const editId = crypto.randomUUID();
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === owner.trackId);
    const recordedRegion = payload.insertion.kind === 'recorded-pass-region';
    if (recordedRegion && (!lane.enabled || !track || track.frozen || lane.writePassComp === undefined)) {
        preparedRefusals.set(action, 'The track or recorded gain automation pass is unavailable for comping.');
        return;
    }
    let comp: { before: NonNullable<typeof lane.writePassComp>; baseValue: number } | undefined;
    if (recordedRegion && lane.writePassComp !== undefined && track !== undefined) {
        const staticValue = minValue < 0 ? gainToDb(track.gain) : track.gain;
        const baseValue = lane.points[0]?.value ?? staticValue;
        if (!Number.isFinite(baseValue) || (lane.points.length === 0 &&
            (baseValue < lane.minValue || baseValue > getAutomationLaneCeiling(lane)))) {
            preparedRefusals.set(action, 'The empty gain lane has no exact exterior curve for this static fader value.');
            return;
        }
        comp = { before: structuredClone(lane.writePassComp), baseValue };
    }
    const planned = planLaneInsertion({ ...owner, minValue, maxValue }, before, payload.insertion, editId, comp);
    if (!planned) {
        if (recordedRegion) {
            preparedRefusals.set(action, 'The gain automation range cannot be comped without changing its outside curve, or its recorded source is no longer available.');
        }
        return;
    }
    const capture = { minValue, maxValue, laneObjectId, before, editId, ...planned };
    if (matchesLane(rawLane, owner, capture, before)) {
        payload.capture = capture;
        rememberPreparedAuthority(action);
    }
}

function findUnavailableReasonForFreshInsertion(action: InsertAutomationLanePoints): string | null {
    const preparedRefusal = preparedRefusals.get(action);
    if (preparedRefusal !== undefined) {
        return preparedRefusal;
    }
    const authority = preparedAuthorities.get(action);
    if (authority === undefined || authority.recordedReplay || action.payload.direction !== undefined) {
        return null;
    }
    const { owner } = action.payload;
    if (!isInsertionOwner(owner)) {
        return null;
    }
    if (action.payload.insertion.kind === 'recorded-pass-region') {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === owner.trackId);
        if (!track || track.frozen) {
            return 'The track is unavailable for gain automation comping.';
        }
    }
    const reason = automationParameterUnavailableReasonPort.read()({
        trackId: owner.trackId,
        parameterTargetId: owner.parameterId,
    });
    return reason ? `Automation is unavailable: ${reason}` : null;
}

export const handleInsertAutomationLanePoints = createHandler<'insertAutomationLanePoints'>({
    materializeCommandArguments: materializeInsertion,
    materializeCommandArgumentsAt: 'execution',
    validate: (action) => findUnavailableReasonForFreshInsertion(action) === null,
    validationRefusalReason: findUnavailableReasonForFreshInsertion,
    admitForwardDispatch: findUnavailableReasonForFreshInsertion,
    describe: (action) => {
        const { insertion } = action.payload;
        let label = 'Add automation point';
        if (isLaneInsertion(insertion)) {
            if (insertion.kind === 'shape') {
                label = 'Insert automation shape';
            } else if (insertion.kind === 'stroke') {
                label = 'Draw automation';
            } else if (insertion.kind === 'recorded-pass-region') {
                label = 'Comp gain automation pass';
            }
        }
        if (action.payload.direction !== undefined || !preparedAuthorities.has(action)) {
            return { label };
        }
        const inverseAction: InsertAutomationLanePoints = {
            type: action.type,
            payload: { ...action.payload, direction: 'undo' },
        };
        replayInverses.add(inverseAction);
        return { label, inverseAction };
    },
    execute: (action) => {
        const { laneId, owner, capture, direction } = action.payload;
        const followerRefusal = findFollowerLaneRefusal(laneId);
        if (followerRefusal) {
            return { status: 'conflict', reason: followerRefusal };
        }
        const authority = preparedAuthorities.get(action);
        if (authority === undefined || !capture) {
            return { status: 'conflict' };
        }

        const expected = direction === 'undo' ? capture.after : capture.before;
        const replacement = direction === 'undo' ? capture.before : capture.after;
        const conflict = 'The automation lane changed before its point insertion could be applied.';
        const check = (document: Readonly<Record<string, unknown>>, points: readonly AutomationPointSnapshot[], side: 'before' | 'after') => {
            const lane = findRawAutomationLane(document, laneId);
            return lane &&
                captureProjectRootIdentity() === authority.rootIdentity &&
                (authority.isCurrent?.() ?? true) &&
                getObjectId(lane) === capture.laneObjectId &&
                matchesLane(lane, owner, capture, points, side)
                ? null
                : conflict;
        };
        const root = getCrdtDoc(ROOT_DOCUMENT);
        const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
        if (
            !root ||
            check(root, expected, direction === 'undo' ? 'after' : 'before') ||
            !lane ||
            !matchesLane(lane, owner, capture, expected, direction === 'undo' ? 'after' : 'before') ||
            !isRestorableAutomationPointSet(replacement)
        ) {
            return { status: 'conflict', reason: conflict };
        }

        const replacementComp = capture.comp?.[direction === 'undo' ? 'before' : 'after'];
        if (replacementComp !== undefined && !isAutomationWritePassComp(replacementComp, is_exact_automation_point)) {
            return { status: 'conflict', reason: conflict };
        }
        restoreAutomationLanePoints(laneId, replacement, replacementComp);
        return {
            status: 'written',
            commitValidation: {
                documentId: ROOT_DOCUMENT,
                beforeCommit: () => {
                    const current = getCrdtDoc(ROOT_DOCUMENT);
                    return current ? check(current, expected, direction === 'undo' ? 'after' : 'before') : conflict;
                },
                beforeMutation: (document) => check(document, expected, direction === 'undo' ? 'after' : 'before'),
                validateDocument: (document) => check(document, replacement, direction === 'undo' ? 'before' : 'after'),
                release: () => undefined,
            },
        };
    },
    validateSessionActionArguments: isCapturedLaneInsertion,
    validateSessionEntry: isLaneInsertionSessionEntry,
    restoreSessionEntry: (entry) => {
        if (entry.inverseAction?.type === 'insertAutomationLanePoints' && isLaneInsertionSessionEntry(entry)) {
            replayInverses.add(entry.inverseAction);
        }
    },
    previewExecution: 'unsupported-external',
    batchExecution: 'singleton',
    canReportConflict: true,
    requiresAbortCompensation: false,
    undoable: true,
});
