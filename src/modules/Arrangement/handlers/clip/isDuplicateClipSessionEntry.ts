import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { isExactMidiClipDataActionSnapshot } from '#/modules/MIDI/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { isExactClipSnapshot } from '../../stores/isExactClipSnapshot';
import { clipSatelliteStateCodec } from '../../useCases/timeOperations/clipSatelliteStateCodec';
import { isRetiredTakeLanes } from '../isRetiredTakeLanes';

const ACTION_KEYS = ['clipId', 'targetClipId'] as const;
const INVERSE_KEYS = ['clipId', 'generatedMidiStateGuard', 'retiredTakeLanes'] as const;
const GUARD_KEYS = ['entityJson', 'midiByClipIdJson', 'clipSatellitesJson', 'clipAutomationLanesJson'] as const;
const SERIALIZED_MIDI_ENTRY_KEYS = ['notes', 'cc', 'pitchBends', 'migrated'] as const;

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

function isValidSerializedMidiMap(midiByClipId: unknown, copyId: string): boolean {
    if (!isRecord(midiByClipId) || !hasExactKeys(midiByClipId, [copyId])) {
        return false;
    }
    const entry = midiByClipId[copyId];
    if (!isRecord(entry) || !hasExactKeys(entry, SERIALIZED_MIDI_ENTRY_KEYS) || typeof entry.migrated !== 'boolean') {
        return false;
    }
    return isExactMidiClipDataActionSnapshot({
        notes: entry.notes,
        controlChanges: entry.cc,
        pitchBends: entry.pitchBends,
    });
}

function areGuardSatellitesAndLanesValid(
    satellites: unknown,
    lanes: unknown,
    copyId: string,
    trackId: string
): boolean {
    const decoded = clipSatelliteStateCodec.decodeEntries(satellites);
    const satellitesValid = decoded !== null && decoded.length === 1 && decoded[0]?.clipId === copyId;
    const lanesValid =
        isExactAutomationLaneSnapshots(lanes) &&
        lanes.every((lane) => lane.clipId === copyId && lane.trackId === trackId);
    return satellitesValid && lanesValid;
}

function readValidatedGuardTrackId(value: unknown, copyId: string): string | null {
    const strings = readGuardStrings(value);
    if (!strings) {
        return null;
    }
    try {
        const entity: unknown = JSON.parse(strings.entityJson);
        if (
            !isRecord(entity) ||
            !isNonEmptyString(entity.trackId) ||
            !isExactClipSnapshot(entity, copyId, entity.trackId)
        ) {
            return null;
        }
        const midiByClipId: unknown = JSON.parse(strings.midiByClipIdJson);
        const satellites: unknown = JSON.parse(strings.clipSatellitesJson);
        const lanes: unknown = JSON.parse(strings.clipAutomationLanesJson);
        if (
            !isValidSerializedMidiMap(midiByClipId, copyId) ||
            !areGuardSatellitesAndLanesValid(satellites, lanes, copyId, entity.trackId)
        ) {
            return null;
        }
        return entity.trackId;
    } catch {
        return null;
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
    if (!keysAllowed || payload.clipId !== copyId) {
        return false;
    }
    const trackId = readValidatedGuardTrackId(payload.generatedMidiStateGuard, copyId);
    if (trackId === null) {
        return false;
    }
    if (Object.hasOwn(payload, 'retiredTakeLanes') && payload.retiredTakeLanes !== undefined) {
        return isRetiredTakeLanes(payload.retiredTakeLanes, copyId, trackId);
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
