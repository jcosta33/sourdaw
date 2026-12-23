import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { isClipShape } from '../../stores/isExactClipSnapshot';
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

type GuardStrings = {
    entityJson: string;
    midiByClipIdJson: string;
    clipSatellitesJson: string;
    clipAutomationLanesJson: string;
};

function readGuardStrings(value: unknown): GuardStrings | null {
    if (!isRecord(value) || !hasExactKeys(value, GUARD_KEYS)) {
        return null;
    }
    const { entityJson, midiByClipIdJson, clipSatellitesJson, clipAutomationLanesJson } = value;
    const allStrings =
        typeof entityJson === 'string' &&
        typeof midiByClipIdJson === 'string' &&
        typeof clipSatellitesJson === 'string' &&
        typeof clipAutomationLanesJson === 'string';
    if (!allStrings) {
        return null;
    }
    return { entityJson, midiByClipIdJson, clipSatellitesJson, clipAutomationLanesJson };
}

function isCreatedClipStateGuard(value: unknown, copyId: string): boolean {
    const strings = readGuardStrings(value);
    if (!strings) {
        return false;
    }
    try {
        const entity: unknown = JSON.parse(strings.entityJson);
        const midiByClipId: unknown = JSON.parse(strings.midiByClipIdJson);
        const satellites: unknown = JSON.parse(strings.clipSatellitesJson);
        const lanes: unknown = JSON.parse(strings.clipAutomationLanesJson);
        const decodedSatellites = clipSatelliteStateCodec.decodeEntries(satellites);
        return (
            isClipShape(entity) &&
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

function readValidDuplicateCopyId(payload: unknown): string | null {
    if (
        !isRecord(payload) ||
        !hasExactKeys(payload, ACTION_KEYS) ||
        !isNonEmptyString(payload.clipId) ||
        !isNonEmptyString(payload.targetClipId) ||
        payload.clipId === payload.targetClipId
    ) {
        return null;
    }
    return payload.targetClipId;
}

function isValidDuplicateInversePayload(payload: unknown, copyId: string): boolean {
    if (!isRecord(payload)) {
        return false;
    }
    const keysAllowed = Object.keys(payload).every((key) => (INVERSE_KEYS as readonly string[]).includes(key));
    if (
        !keysAllowed ||
        payload.clipId !== copyId ||
        !isCreatedClipStateGuard(payload.generatedMidiStateGuard, copyId)
    ) {
        return false;
    }
    if (Object.hasOwn(payload, 'retiredTakeLanes') && payload.retiredTakeLanes !== undefined) {
        return isRetiredTakeLanes(payload.retiredTakeLanes, copyId);
    }
    return true;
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
    const copyId = readValidDuplicateCopyId(entry.action.payload);
    return copyId !== null && isValidDuplicateInversePayload(entry.inverseAction.payload, copyId);
}

export function isDuplicateClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isDuplicateClipActionSessionEntry(entry, 'duplicateClip');
}

export function isDuplicateClipToNextBarSessionEntry(entry: HandlerSessionActionEntry): boolean {
    return isDuplicateClipActionSessionEntry(entry, 'duplicateClipToNextBar');
}
