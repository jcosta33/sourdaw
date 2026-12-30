import { getObjectId } from '@automerge/automerge';

import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { gainToDb } from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type HandlerExecutionResult, type HandlerMaterializationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { type AutomationLane } from '../../models/Automation';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { isAutomationWritePassComp } from '../../services/isAutomationWritePassComp';
import { is_exact_automation_point } from '../../stores/automationStore';
import { readAutomationWritePassComp } from '../../stores/readAutomationWritePassComp';
import { automationParameterUnavailableReasonPort } from '../../useCases/automation/automationParameterRangeDependencies';
import { findFollowerLaneRefusal } from '../../useCases/automation/findFollowerLaneRefusal';
import { getAutomationLaneCeiling } from '../../useCases/automation/getAutomationLaneCeiling';
import { restoreAutomationLanePoints } from '../../useCases/automation/restoreAutomationLanePoints';
import { captureGainRecordingHistoryBoundary } from '../../useCases/automationRecording/captureGainRecordingHistoryBoundary';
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
const INSERTION_CONFLICT = 'The automation lane changed before its point insertion could be applied.';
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
    { points, side = 'before' }: { points: readonly AutomationPointSnapshot[]; side?: 'before' | 'after' }
): boolean {
    return (
        hasOwner(lane, owner) &&
        lane.minValue === capture.minValue &&
        lane.maxValue === capture.maxValue &&
        lane.linkedLaneId === undefined &&
        isRestorableAutomationPointSet(lane.points) &&
        pointsMatch(lane.points, points) &&
        (capture.comp === undefined ||
            valuesEqual(readAutomationWritePassComp(lane, is_exact_automation_point), capture.comp[side]))
    );
}

function hasExpectedProjection(
    lane: AutomationLane | undefined,
    owner: InsertionOwner,
    capture: InsertionCapture,
    snapshot: { points: readonly AutomationPointSnapshot[]; side: 'before' | 'after' }
): boolean {
    return lane !== undefined && matchesLane(lane, owner, capture, snapshot);
}

function gainExteriorBase(lane: AutomationLane, gain: number): number | null {
    let staticValue = gain;
    if (lane.minValue < 0) {
        staticValue = gainToDb(gain);
    }
    const baseValue = lane.points[0]?.value ?? staticValue;
    if (
        !Number.isFinite(baseValue) ||
        (lane.points.length === 0 && (baseValue < lane.minValue || baseValue > getAutomationLaneCeiling(lane)))
    ) {
        return null;
    }
    return baseValue;
}

function captureCompSource(action: InsertAutomationLanePoints, lane: AutomationLane) {
    if (action.payload.insertion.kind !== 'recorded-pass-region') {
        return undefined;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === action.payload.owner.trackId);
    if (!lane.enabled || !track || track.frozen || lane.writePassComp === undefined) {
        preparedRefusals.set(action, 'The track or recorded gain automation pass is unavailable for comping.');
        return false;
    }
    const baseValue = gainExteriorBase(lane, track.gain);
    if (baseValue === null) {
        preparedRefusals.set(action, 'The empty gain lane has no exact exterior curve for this static fader value.');
        return false;
    }
    return { before: structuredClone(lane.writePassComp), baseValue };
}

function rememberUnplannedComp(action: InsertAutomationLanePoints): void {
    if (action.payload.insertion.kind === 'recorded-pass-region') {
        preparedRefusals.set(
            action,
            'The gain automation range cannot be comped without changing its outside curve, or its recorded source is no longer available.'
        );
    }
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

type FreshInsertionPayload = InsertAutomationLanePoints['payload'] & {
    insertion: Parameters<typeof planLaneInsertion>[2];
};

function isFreshInsertionAdmitted(
    payload: InsertAutomationLanePoints['payload'],
    context: HandlerMaterializationContext | undefined
): payload is FreshInsertionPayload {
    return (
        isLaneInsertion(payload.insertion) &&
        isInsertionOwner(payload.owner) &&
        (context === undefined || context.actions.length === 1)
    );
}

function materializeInsertion(action: InsertAutomationLanePoints, context?: HandlerMaterializationContext): void {
    const payload = action.payload;
    if (Object.hasOwn(payload, 'capture') || Object.hasOwn(payload, 'direction')) {
        if (canReplay(action, context) && isCapturedLaneInsertion(payload)) {
            rememberPreparedAuthority(action, context, true);
        }
        return;
    }
    if (!isFreshInsertionAdmitted(payload, context)) {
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
    const comp = captureCompSource(action, lane);
    if (comp === false) {
        return;
    }
    const planned = planLaneInsertion({ ...owner, minValue, maxValue }, before, payload.insertion, { editId, comp });
    if (!planned) {
        rememberUnplannedComp(action);
        return;
    }
    const capture = { minValue, maxValue, laneObjectId, before, editId, ...planned };
    if (matchesLane(rawLane, owner, capture, { points: before })) {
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

function createInsertionCheck(
    laneId: string,
    owner: InsertionOwner,
    capture: InsertionCapture,
    authority: PreparedAuthority
) {
    return (
        document: Readonly<Record<string, unknown>>,
        points: readonly AutomationPointSnapshot[],
        side: 'before' | 'after'
    ) => {
        const lane = findRawAutomationLane(document, laneId);
        return lane &&
            captureProjectRootIdentity() === authority.rootIdentity &&
            (authority.isCurrent?.() ?? true) &&
            getObjectId(lane) === capture.laneObjectId &&
            matchesLane(lane, owner, capture, { points, side })
            ? null
            : INSERTION_CONFLICT;
    };
}

function captureInsertionRecordingBoundary(
    lane: AutomationLane | undefined,
    action: InsertAutomationLanePoints,
    authority: PreparedAuthority,
    published: {
        check: ReturnType<typeof createInsertionCheck>;
        points: readonly AutomationPointSnapshot[];
        side: 'before' | 'after';
        comp: AutomationLane['writePassComp'] | null;
    }
): () => void {
    if (!lane || authority.recordedReplay || action.payload.direction !== undefined) {
        return () => undefined;
    }
    const completeRecording = captureGainRecordingHistoryBoundary(lane);
    if (completeRecording === undefined) {
        return () => undefined;
    }
    const expectedComp = published.comp ?? lane.writePassComp ?? null;
    return () => {
        const current = getCrdtDoc(ROOT_DOCUMENT);
        if (!current || published.check(current, published.points, published.side)) {
            return;
        }
        const raw = findRawAutomationLane(current, lane.id);
        if (
            !raw ||
            !valuesEqual(readAutomationWritePassComp(raw, is_exact_automation_point) ?? null, expectedComp)
        ) {
            return;
        }
        completeRecording();
    };
}

function executePreparedInsertion(
    action: InsertAutomationLanePoints,
    authority: PreparedAuthority,
    capture: InsertionCapture
): HandlerExecutionResult {
    const { laneId, owner, direction } = action.payload;
    let expected = capture.before;
    let replacement = capture.after;
    let expectedSide: 'before' | 'after' = 'before';
    let replacementSide: 'before' | 'after' = 'after';
    if (direction === 'undo') {
        expected = capture.after;
        replacement = capture.before;
        expectedSide = 'after';
        replacementSide = 'before';
    }
    const check = createInsertionCheck(laneId, owner, capture, authority);
    const root = getCrdtDoc(ROOT_DOCUMENT);
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    if (
        !root ||
        check(root, expected, expectedSide) ||
        !hasExpectedProjection(lane, owner, capture, { points: expected, side: expectedSide }) ||
        !isRestorableAutomationPointSet(replacement)
    ) {
        return { status: 'conflict', reason: INSERTION_CONFLICT };
    }
    const replacementComp = capture.comp?.[replacementSide];
    if (replacementComp !== undefined && !isAutomationWritePassComp(replacementComp, is_exact_automation_point)) {
        return { status: 'conflict', reason: INSERTION_CONFLICT };
    }
    const afterPublication = captureInsertionRecordingBoundary(lane, action, authority, {
        check,
        points: replacement,
        side: replacementSide,
        comp: replacementComp,
    });
    restoreAutomationLanePoints(laneId, replacement, replacementComp);
    return {
        status: 'written',
        commitValidation: {
            documentId: ROOT_DOCUMENT,
            beforeCommit: () => {
                const current = getCrdtDoc(ROOT_DOCUMENT);
                return current ? check(current, expected, expectedSide) : INSERTION_CONFLICT;
            },
            beforeMutation: (document) => check(document, expected, expectedSide),
            validateDocument: (document) => check(document, replacement, replacementSide),
            afterPublication,
            release: () => undefined,
        },
    };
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
        const { laneId, capture } = action.payload;
        const followerRefusal = findFollowerLaneRefusal(laneId);
        if (followerRefusal) {
            return { status: 'conflict', reason: followerRefusal };
        }
        const authority = preparedAuthorities.get(action);
        if (authority === undefined || !capture) {
            return { status: 'conflict' };
        }

        return executePreparedInsertion(action, authority, capture);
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
