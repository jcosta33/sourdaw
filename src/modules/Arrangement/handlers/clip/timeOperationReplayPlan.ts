import { type AppAction } from '#/utils/handlerContract';

import { type GlobalTimeReplayPlan } from '../../models/GlobalTimeReplayPlan';
import { type GlobalTimeOperation } from '../../useCases/timeOperations/globalTimeOperationInput';
import { prepareGlobalTimeOperationReplayPlan } from '../../useCases/timeOperations/prepareGlobalTimeOperationReplayPlan';

export type MaterializedTimeOperationActionType = 'deleteTime' | 'duplicateTimeRange';

type TimeOperationAction = Extract<AppAction, { type: MaterializedTimeOperationActionType }>;

const PAYLOAD_KEYS = ['startBeat', 'endBeat', 'replayPlan'] as const;
const REPLAY_PLAN_KEYS = ['version', 'operation', 'clips', 'midi'] as const;
const RANGE_OPERATION_KEYS = ['type', 'startBeat', 'endBeat'] as const;
const CLIP_KEYS = ['role', 'sourceTrackId', 'sourceClipId', 'targetClipId'] as const;
const MIDI_PLAN_KEYS = ['version', 'notes'] as const;
const MIDI_NOTE_KEYS = [
    'role',
    'sourceClipId',
    'sourceNoteId',
    'sourceNoteIndex',
    'targetClipId',
    'targetNoteId',
] as const;
const DELETE_CLIP_ROLES: readonly string[] = ['delete-right', 'delete-discard'];
const DUPLICATE_CLIP_ROLES: readonly string[] = ['duplicate-copy'];
const DELETE_NOTE_ROLES: readonly string[] = ['split-right'];
const DUPLICATE_NOTE_ROLES: readonly string[] = ['duplicate-clone'];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim() !== '';
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isReplayRangeOperation(
    value: unknown,
    operationType: 'delete' | 'duplicate',
    startBeat: number,
    endBeat: number
): boolean {
    return (
        isRecord(value) &&
        hasExactKeys(value, RANGE_OPERATION_KEYS) &&
        value.type === operationType &&
        value.startBeat === startBeat &&
        value.endBeat === endBeat
    );
}

function isReplayClip(value: unknown, allowedRoles: readonly string[]): boolean {
    return (
        isRecord(value) &&
        hasExactKeys(value, CLIP_KEYS) &&
        typeof value.role === 'string' &&
        allowedRoles.includes(value.role) &&
        isNonEmptyString(value.sourceTrackId) &&
        isNonEmptyString(value.sourceClipId) &&
        isNonEmptyString(value.targetClipId)
    );
}

function isReplayMidiNote(value: unknown, allowedRoles: readonly string[]): boolean {
    return (
        isRecord(value) &&
        hasExactKeys(value, MIDI_NOTE_KEYS) &&
        typeof value.role === 'string' &&
        allowedRoles.includes(value.role) &&
        isNonEmptyString(value.sourceClipId) &&
        isNonEmptyString(value.sourceNoteId) &&
        typeof value.sourceNoteIndex === 'number' &&
        Number.isInteger(value.sourceNoteIndex) &&
        value.sourceNoteIndex >= 0 &&
        isNonEmptyString(value.targetClipId) &&
        isNonEmptyString(value.targetNoteId)
    );
}

function hasUniqueIds(entries: readonly unknown[], field: string): boolean {
    const seen = new Set<string>();
    for (const entry of entries) {
        if (!isRecord(entry) || typeof entry[field] !== 'string') {
            return false;
        }
        if (seen.has(entry[field])) {
            return false;
        }
        seen.add(entry[field]);
    }
    return true;
}

function isReplayMidiPlan(value: unknown, operationType: 'delete' | 'duplicate'): boolean {
    if (
        !isRecord(value) ||
        !hasExactKeys(value, MIDI_PLAN_KEYS) ||
        value.version !== 1 ||
        !Array.isArray(value.notes)
    ) {
        return false;
    }
    const roles = operationType === 'delete' ? DELETE_NOTE_ROLES : DUPLICATE_NOTE_ROLES;
    return (
        value.notes.every((note: unknown) => isReplayMidiNote(note, roles)) && hasUniqueIds(value.notes, 'targetNoteId')
    );
}

function isReplayPlan(
    value: unknown,
    actionType: MaterializedTimeOperationActionType,
    startBeat: number,
    endBeat: number
): value is GlobalTimeReplayPlan {
    if (!isRecord(value) || !hasExactKeys(value, REPLAY_PLAN_KEYS) || value.version !== 1) {
        return false;
    }
    const operationType = actionType === 'deleteTime' ? 'delete' : 'duplicate';
    if (!isReplayRangeOperation(value.operation, operationType, startBeat, endBeat)) {
        return false;
    }
    if (!Array.isArray(value.clips)) {
        return false;
    }
    const clipRoles = operationType === 'delete' ? DELETE_CLIP_ROLES : DUPLICATE_CLIP_ROLES;
    if (!value.clips.every((clip: unknown) => isReplayClip(clip, clipRoles))) {
        return false;
    }
    if (!hasUniqueIds(value.clips, 'targetClipId')) {
        return false;
    }
    return isReplayMidiPlan(value.midi, operationType);
}

function timeOperationFor(
    actionType: MaterializedTimeOperationActionType,
    startBeat: number,
    endBeat: number
): GlobalTimeOperation {
    if (actionType === 'deleteTime') {
        return { type: 'delete', startBeat, endBeat };
    }
    return { type: 'duplicate', startBeat, endBeat };
}

export function isMaterializedTimeOperationPayload(
    actionType: MaterializedTimeOperationActionType,
    payload: unknown
): boolean {
    if (!isRecord(payload) || !hasExactKeys(payload, PAYLOAD_KEYS)) {
        return false;
    }
    const { startBeat, endBeat, replayPlan } = payload;
    if (!isFiniteNumber(startBeat) || startBeat < 0 || !isFiniteNumber(endBeat) || endBeat <= startBeat) {
        return false;
    }
    return isReplayPlan(replayPlan, actionType, startBeat, endBeat);
}

export function materializeTimeOperationReplayPlan(action: TimeOperationAction): void {
    if (action.payload.replayPlan !== undefined) {
        return;
    }
    const plan = prepareGlobalTimeOperationReplayPlan(
        timeOperationFor(action.type, action.payload.startBeat, action.payload.endBeat)
    );
    if (plan !== null) {
        action.payload.replayPlan = plan;
    }
}
