import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { is_exact_automation_point } from '../../stores/automationStore';

import { automationPointSnapshotsMatch } from './automationPointSnapshotsMatch';
import { isRestoreAutomationPointPresencePayload } from './handleRestoreAutomationPointPresence';

type RemoveAutomationPointPayload = Extract<AppAction, { type: 'removeAutomationPoint' }>['payload'];
type AddAutomationPointPayload = Extract<AppAction, { type: 'addAutomationPoint' }>['payload'];

const REMOVE_POINT_ALLOWED_KEYS = new Set(['laneId', 'pointIndex', 'pointId', 'expectedPoint']);
const ADD_POINT_ALLOWED_KEYS = new Set([
    'laneId',
    'pointId',
    'beat',
    'curve',
    'tension',
    'stairSteps',
    'cp1',
    'cp2',
    'value',
    'valueDb',
    'deltaDb',
]);
const AUTOMATION_CURVES = new Set(['linear', 'exponential', 'step', 's-curve', 'stairs', 'smooth', 'bezier']);
const LEVEL_KEYS = ['value', 'valueDb', 'deltaDb'] as const;

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isExactControlPoint(value: unknown): value is { x: number; y: number } {
    return (
        isRecord(value) &&
        Object.keys(value).length === 2 &&
        Object.hasOwn(value, 'x') &&
        Object.hasOwn(value, 'y') &&
        isFiniteNumber(value.x) &&
        isFiniteNumber(value.y)
    );
}

function ownersMatch(
    left: { trackId: string; parameterId: string; clipId?: string; linkedLaneId: string },
    right: { trackId: string; parameterId: string; clipId?: string; linkedLaneId: string }
): boolean {
    return (
        left.trackId === right.trackId &&
        left.parameterId === right.parameterId &&
        left.clipId === right.clipId &&
        left.linkedLaneId === right.linkedLaneId
    );
}

function hasValidOptionalExpectedPoint(payload: Record<string, unknown>): boolean {
    if (payload.expectedPoint === undefined) {
        return true;
    }
    if (!is_exact_automation_point(payload.expectedPoint)) {
        return false;
    }
    return payload.pointId === undefined || payload.expectedPoint.id === payload.pointId;
}

export function isRemoveAutomationPointPayload(payload: unknown): payload is RemoveAutomationPointPayload {
    return (
        isRecord(payload) &&
        Object.keys(payload).every((key) => REMOVE_POINT_ALLOWED_KEYS.has(key)) &&
        Object.hasOwn(payload, 'laneId') &&
        isNonEmptyString(payload.laneId) &&
        Object.hasOwn(payload, 'pointIndex') &&
        typeof payload.pointIndex === 'number' &&
        Number.isSafeInteger(payload.pointIndex) &&
        payload.pointIndex >= 0 &&
        (payload.pointId === undefined || isNonEmptyString(payload.pointId)) &&
        hasValidOptionalExpectedPoint(payload)
    );
}

function hasValidOptionalShapeFields(payload: Record<string, unknown>): boolean {
    if (payload.curve !== undefined && (typeof payload.curve !== 'string' || !AUTOMATION_CURVES.has(payload.curve))) {
        return false;
    }
    if (payload.tension !== undefined && !isFiniteNumber(payload.tension)) {
        return false;
    }
    if (payload.stairSteps !== undefined && (!isFiniteNumber(payload.stairSteps) || payload.stairSteps < 0)) {
        return false;
    }
    return true;
}

function hasValidOptionalControlPoints(payload: Record<string, unknown>): boolean {
    if (payload.cp1 !== undefined && !isExactControlPoint(payload.cp1)) {
        return false;
    }
    if (payload.cp2 !== undefined && !isExactControlPoint(payload.cp2)) {
        return false;
    }
    return true;
}

function hasValidOptionalAddPointFields(payload: Record<string, unknown>): boolean {
    if (payload.pointId !== undefined && !isNonEmptyString(payload.pointId)) {
        return false;
    }
    return hasValidOptionalShapeFields(payload) && hasValidOptionalControlPoints(payload);
}

export function isValidAddAutomationPointPayload(payload: unknown): payload is AddAutomationPointPayload {
    if (
        !isRecord(payload) ||
        !Object.keys(payload).every((key) => ADD_POINT_ALLOWED_KEYS.has(key)) ||
        !Object.hasOwn(payload, 'laneId') ||
        !isNonEmptyString(payload.laneId) ||
        !Object.hasOwn(payload, 'beat') ||
        !isFiniteNumber(payload.beat) ||
        payload.beat < 0 ||
        !hasValidOptionalAddPointFields(payload)
    ) {
        return false;
    }
    const presentLevelKeys = LEVEL_KEYS.filter((key) => payload[key] !== undefined);
    const levelKey = presentLevelKeys[0];
    return presentLevelKeys.length === 1 && levelKey !== undefined && isFiniteNumber(payload[levelKey]);
}

function controlPointMatches(
    left: { readonly x: number; readonly y: number } | undefined,
    right: { readonly x: number; readonly y: number } | undefined
): boolean {
    return left?.x === right?.x && left?.y === right?.y;
}

function expectedPointMatchesAddPayload(
    expectedPoint: NonNullable<RemoveAutomationPointPayload['expectedPoint']>,
    addPayload: AddAutomationPointPayload
): boolean {
    if (
        expectedPoint.id !== addPayload.pointId ||
        expectedPoint.beat !== addPayload.beat ||
        expectedPoint.curve !== (addPayload.curve ?? 'linear') ||
        expectedPoint.tension !== (addPayload.tension ?? 0) ||
        expectedPoint.stairSteps !== addPayload.stairSteps ||
        !controlPointMatches(expectedPoint.cp1, addPayload.cp1) ||
        !controlPointMatches(expectedPoint.cp2, addPayload.cp2)
    ) {
        return false;
    }
    return addPayload.value === undefined || expectedPoint.value === addPayload.value;
}

function toInversePointSnapshot(inverse: AddAutomationPointPayload) {
    const snapshot: {
        id?: string;
        beat: number;
        value: number;
        curve: string;
        tension: number;
        stairSteps?: number;
        cp1?: { x: number; y: number };
        cp2?: { x: number; y: number };
    } = {
        beat: inverse.beat,
        value: inverse.value ?? Number.NaN,
        curve: inverse.curve ?? '',
        tension: inverse.tension ?? Number.NaN,
    };
    if (inverse.pointId !== undefined) {
        snapshot.id = inverse.pointId;
    }
    if (inverse.stairSteps !== undefined) {
        snapshot.stairSteps = inverse.stairSteps;
    }
    if (inverse.cp1 !== undefined) {
        snapshot.cp1 = inverse.cp1;
    }
    if (inverse.cp2 !== undefined) {
        snapshot.cp2 = inverse.cp2;
    }
    return snapshot;
}

export function isAddAutomationPointSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (
        action.type !== 'addAutomationPoint' ||
        redoAction !== undefined ||
        inverseAction?.type !== 'removeAutomationPoint' ||
        !isValidAddAutomationPointPayload(action.payload)
    ) {
        return false;
    }
    if (
        !isRemoveAutomationPointPayload(inverseAction.payload) ||
        inverseAction.payload.laneId !== action.payload.laneId ||
        !isNonEmptyString(action.payload.pointId) ||
        inverseAction.payload.pointId !== action.payload.pointId
    ) {
        return false;
    }
    const expectedPoint = inverseAction.payload.expectedPoint;
    if (expectedPoint !== undefined) {
        return expectedPointMatchesAddPayload(expectedPoint, action.payload);
    }
    return true;
}

type RestorePresencePayload = Extract<AppAction, { type: 'restoreAutomationPointPresence' }>['payload'];

function hasMatchingPresencePair(laneId: string, inv: RestorePresencePayload, redo: RestorePresencePayload): boolean {
    return (
        inv.laneId === laneId &&
        redo.laneId === laneId &&
        inv.expectedPresence === 'absent' &&
        inv.replacementPresence === 'present' &&
        redo.expectedPresence === 'present' &&
        redo.replacementPresence === 'absent'
    );
}

function hasMatchingPointSnapshots(
    actionPointId: string | undefined,
    inv: RestorePresencePayload,
    redo: RestorePresencePayload
): boolean {
    return (
        inv.equalBeatIndex === redo.equalBeatIndex &&
        automationPointSnapshotsMatch([inv.point], [redo.point]) &&
        automationPointSnapshotsMatch(inv.expectedEqualBeatPoints, redo.expectedEqualBeatPoints) &&
        (actionPointId === undefined || inv.point.id === actionPointId)
    );
}

function isLinkedFollowerRemovePair(
    actionPayload: RemoveAutomationPointPayload,
    inverseAction: HandlerSessionActionEntry['inverseAction'],
    redoAction: HandlerSessionActionEntry['redoAction']
): boolean {
    if (
        inverseAction?.type !== 'restoreAutomationPointPresence' ||
        redoAction?.type !== 'restoreAutomationPointPresence' ||
        !isRestoreAutomationPointPresencePayload(inverseAction.payload) ||
        !isRestoreAutomationPointPresencePayload(redoAction.payload)
    ) {
        return false;
    }
    const inv = inverseAction.payload;
    const redo = redoAction.payload;
    return (
        hasMatchingPresencePair(actionPayload.laneId, inv, redo) &&
        ownersMatch(inv.owner, redo.owner) &&
        hasMatchingPointSnapshots(actionPayload.pointId, inv, redo) &&
        (actionPayload.expectedPoint === undefined ||
            automationPointSnapshotsMatch([actionPayload.expectedPoint], [inv.point]))
    );
}

function isValidUnlinkedRemoveInverse(
    actionPayload: RemoveAutomationPointPayload,
    inverseAction: HandlerSessionActionEntry['inverseAction']
): boolean {
    if (inverseAction?.type !== 'addAutomationPoint' || !isValidAddAutomationPointPayload(inverseAction.payload)) {
        return false;
    }
    const inverse = inverseAction.payload;
    if (
        inverse.value === undefined ||
        inverse.curve === undefined ||
        inverse.tension === undefined ||
        inverse.laneId !== actionPayload.laneId ||
        (actionPayload.pointId !== undefined && inverse.pointId !== actionPayload.pointId)
    ) {
        return false;
    }
    if (actionPayload.expectedPoint !== undefined) {
        return automationPointSnapshotsMatch([actionPayload.expectedPoint], [toInversePointSnapshot(inverse)]);
    }
    return true;
}

export function isRemoveAutomationPointSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'removeAutomationPoint' || !isRemoveAutomationPointPayload(action.payload)) {
        return false;
    }
    if (inverseAction === null && redoAction === undefined) {
        return true;
    }
    if (redoAction === undefined && inverseAction?.type === 'addAutomationPoint') {
        return isValidUnlinkedRemoveInverse(action.payload, inverseAction);
    }
    return isLinkedFollowerRemovePair(action.payload, inverseAction, redoAction);
}
