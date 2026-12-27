import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { is_exact_automation_point } from '../../stores/automationStore';
import { restoreAutomationPointPresence } from '../../useCases/automation/restoreAutomationPointPresence';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

type ReplayAction = Extract<AppAction, { type: 'restoreAutomationPointPresence' }>;
type ValidatedReplayPayload = Omit<ReplayAction['payload'], 'point'> & { point: AutomationPoint };

function controlPointsMatch(
    left: { x: number; y: number } | undefined,
    right: { readonly x: number; readonly y: number } | undefined
): boolean {
    return left?.x === right?.x && left?.y === right?.y;
}

function pointsMatch(point: AutomationPoint, expected: AutomationPointSnapshot): boolean {
    return (
        point.id === expected.id &&
        point.beat === expected.beat &&
        point.value === expected.value &&
        point.curve === expected.curve &&
        point.tension === expected.tension &&
        point.stairSteps === expected.stairSteps &&
        controlPointsMatch(point.cp1, expected.cp1) &&
        controlPointsMatch(point.cp2, expected.cp2)
    );
}

function ownerMatches(lane: AutomationLane, action: ReplayAction): boolean {
    const owner = action.payload.owner;
    return (
        lane.trackId === owner.trackId &&
        lane.parameterId === owner.parameterId &&
        lane.clipId === owner.clipId &&
        lane.linkedLaneId === owner.linkedLaneId
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isValidOwner(owner: unknown): owner is ValidatedReplayPayload['owner'] {
    if (!isRecord(owner)) {
        return false;
    }
    const allowedKeys = new Set(['trackId', 'parameterId', 'clipId', 'linkedLaneId']);
    return (
        isNonEmptyString(owner.trackId) &&
        isNonEmptyString(owner.parameterId) &&
        isNonEmptyString(owner.linkedLaneId) &&
        (!Object.hasOwn(owner, 'clipId') || isNonEmptyString(owner.clipId)) &&
        Object.keys(owner).every((key) => allowedKeys.has(key))
    );
}

function isPresence(value: unknown): value is 'present' | 'absent' {
    return value === 'present' || value === 'absent';
}

function areValidEqualBeatPoints(value: unknown, beat: number): value is AutomationPoint[] {
    if (!Array.isArray(value)) {
        return false;
    }
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
            return false;
        }
        const point: unknown = value[index];
        if (!is_exact_automation_point(point) || point.beat !== beat) {
            return false;
        }
    }
    return true;
}

function hasUniqueEqualBeatPointIds(point: AutomationPoint, peers: readonly AutomationPoint[]): boolean {
    const seenIds = new Set<string>();
    if (point.id !== undefined) {
        seenIds.add(point.id);
    }
    for (const candidate of peers) {
        if (candidate.id === undefined) {
            continue;
        }
        if (seenIds.has(candidate.id)) {
            return false;
        }
        seenIds.add(candidate.id);
    }
    return true;
}

function hasValidEqualBeatPlacement(
    point: AutomationPoint,
    equalBeatIndex: unknown,
    expectedEqualBeatPoints: unknown
): expectedEqualBeatPoints is AutomationPoint[] {
    if (
        typeof equalBeatIndex !== 'number' ||
        !Number.isInteger(equalBeatIndex) ||
        equalBeatIndex < 0 ||
        !areValidEqualBeatPoints(expectedEqualBeatPoints, point.beat) ||
        equalBeatIndex > expectedEqualBeatPoints.length
    ) {
        return false;
    }
    return hasUniqueEqualBeatPointIds(point, expectedEqualBeatPoints);
}

function hasExactPresencePayloadKeys(payload: Record<string, unknown>): boolean {
    return (
        Object.keys(payload).length === 7 &&
        Object.hasOwn(payload, 'laneId') &&
        Object.hasOwn(payload, 'owner') &&
        Object.hasOwn(payload, 'point') &&
        Object.hasOwn(payload, 'equalBeatIndex') &&
        Object.hasOwn(payload, 'expectedEqualBeatPoints') &&
        Object.hasOwn(payload, 'expectedPresence') &&
        Object.hasOwn(payload, 'replacementPresence')
    );
}

export function isRestoreAutomationPointPresencePayload(payload: unknown): payload is ValidatedReplayPayload {
    if (!isRecord(payload) || !hasExactPresencePayloadKeys(payload)) {
        return false;
    }
    if (!isValidOwner(payload.owner) || !is_exact_automation_point(payload.point)) {
        return false;
    }
    return (
        isNonEmptyString(payload.laneId) &&
        hasValidEqualBeatPlacement(payload.point, payload.equalBeatIndex, payload.expectedEqualBeatPoints) &&
        isPresence(payload.expectedPresence) &&
        isPresence(payload.replacementPresence) &&
        payload.expectedPresence !== payload.replacementPresence
    );
}

function findMatchedPointIndex(lane: AutomationLane, point: AutomationPointSnapshot): number | null {
    const candidateIndexes = lane.points.flatMap((candidate, index) => {
        if (point.id !== undefined) {
            return candidate.id === point.id ? [index] : [];
        }
        return pointsMatch(candidate, point) ? [index] : [];
    });
    if (candidateIndexes.length > 1) {
        return null;
    }
    return candidateIndexes[0] ?? -1;
}

function matchesAbsentTarget(lane: AutomationLane, action: ReplayAction): boolean {
    const { point, replacementPresence, expectedEqualBeatPoints } = action.payload;
    if (point.id === undefined && lane.points.some((candidate) => candidate.beat === point.beat)) {
        return false;
    }
    if (replacementPresence !== 'present') {
        return true;
    }
    return samePoints(
        lane.points.filter((candidate) => candidate.beat === point.beat),
        expectedEqualBeatPoints
    );
}

function resolveMatch(action: ReplayAction): { lane: AutomationLane; matchedIndex: number } | null {
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
    if (!lane || !ownerMatches(lane, action)) {
        return null;
    }
    const matchedIndex = findMatchedPointIndex(lane, action.payload.point);
    if (matchedIndex === null) {
        return null;
    }
    const matchedPoint = lane.points[matchedIndex];
    if (matchedPoint !== undefined && !pointsMatch(matchedPoint, action.payload.point)) {
        return null;
    }
    if (matchedIndex < 0 && !matchesAbsentTarget(lane, action)) {
        return null;
    }
    const isPresent = matchedIndex >= 0;
    if ((action.payload.expectedPresence === 'present') !== isPresent) {
        return null;
    }
    return { lane, matchedIndex };
}

function samePoints(actual: readonly AutomationPoint[], expected: readonly AutomationPointSnapshot[]): boolean {
    return (
        actual.length === expected.length &&
        actual.every((point, index) => {
            const expectedPoint = expected[index];
            return expectedPoint !== undefined && pointsMatch(point, expectedPoint);
        })
    );
}

export const handleRestoreAutomationPointPresence = createHandler<'restoreAutomationPointPresence'>({
    execute: (action) => {
        const payload = action.payload;
        if (!isRestoreAutomationPointPresencePayload(payload)) {
            return { status: 'conflict' };
        }
        const resolved = resolveMatch(action);
        if (!resolved) {
            return { status: 'conflict' };
        }
        restoreAutomationPointPresence({
            laneId: action.payload.laneId,
            point: payload.point,
            equalBeatIndex: payload.equalBeatIndex,
            replacementPresence: payload.replacementPresence,
            matchedIndex: resolved.matchedIndex,
        });
        return { status: 'written' };
    },
    canReportConflict: true,
    describe: () => ({ label: 'Restore automation point' }),
    validateSessionActionArguments: isRestoreAutomationPointPresencePayload,
    undoable: false,
});
