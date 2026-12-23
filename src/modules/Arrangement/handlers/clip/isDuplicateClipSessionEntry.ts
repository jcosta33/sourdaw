import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { clipSatelliteStateCodec } from '../../useCases/timeOperations/clipSatelliteStateCodec';
import { isRetiredTakeLanes } from '../isRetiredTakeLanes';

const ACTION_KEYS = ['clipId', 'targetClipId'] as const;
const INVERSE_KEYS = ['clipId', 'generatedMidiStateGuard', 'retiredTakeLanes'] as const;
const GUARD_KEYS = ['entityJson', 'midiByClipIdJson', 'clipSatellitesJson', 'clipAutomationLanesJson'] as const;

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isCreatedClipStateGuard(value: unknown, copyId: string): boolean {
    if (!isRecord(value) || !hasExactKeys(value, GUARD_KEYS)) {
        return false;
    }
    const { entityJson, midiByClipIdJson, clipSatellitesJson, clipAutomationLanesJson } = value;
    if (
        typeof entityJson !== 'string' ||
        typeof midiByClipIdJson !== 'string' ||
        typeof clipSatellitesJson !== 'string' ||
        typeof clipAutomationLanesJson !== 'string'
    ) {
        return false;
    }
    try {
        const entity: unknown = JSON.parse(entityJson);
        const midiByClipId: unknown = JSON.parse(midiByClipIdJson);
        const satellites: unknown = JSON.parse(clipSatellitesJson);
        const lanes: unknown = JSON.parse(clipAutomationLanesJson);
        const decodedSatellites = clipSatelliteStateCodec.decodeEntries(satellites);
        return (
            isRecord(entity) &&
            entity.id === copyId &&
            isRecord(midiByClipId) &&
            decodedSatellites !== null &&
            decodedSatellites.length === 1 &&
            decodedSatellites[0]?.clipId === copyId &&
            isExactAutomationLaneSnapshots(lanes) &&
            lanes.every((lane) => lane.clipId === copyId)
        );
    } catch {
        return false;
    }
}

function isDuplicateClipActionSessionEntry(
    entry: HandlerSessionActionEntry,
    expectedType: 'duplicateClip' | 'duplicateClipToNextBar'
): boolean {
    if (
        entry.action.type !== expectedType ||
        entry.inverseAction?.type !== 'discardDuplicatedClip' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    if (
        !isRecord(actionPayload) ||
        !hasExactKeys(actionPayload, ACTION_KEYS) ||
        !isNonEmptyString(actionPayload.clipId) ||
        !isNonEmptyString(actionPayload.targetClipId) ||
        actionPayload.clipId === actionPayload.targetClipId
    ) {
        return false;
    }
    const copyId = actionPayload.targetClipId;
    const inversePayload = entry.inverseAction.payload;
    if (!isRecord(inversePayload)) {
        return false;
    }
    const keysAllowed = Object.keys(inversePayload).every((key) => (INVERSE_KEYS as readonly string[]).includes(key));
    if (!keysAllowed || inversePayload.clipId !== copyId) {
        return false;
    }
    if (!isCreatedClipStateGuard(inversePayload.generatedMidiStateGuard, copyId)) {
        return false;
    }
    if (Object.hasOwn(inversePayload, 'retiredTakeLanes') && inversePayload.retiredTakeLanes !== undefined) {
        return isRetiredTakeLanes(inversePayload.retiredTakeLanes, copyId);
    }
    return true;
}

export function isDuplicateClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isDuplicateClipActionSessionEntry(entry, 'duplicateClip');
}

export function isDuplicateClipToNextBarSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isDuplicateClipActionSessionEntry(entry, 'duplicateClipToNextBar');
}
