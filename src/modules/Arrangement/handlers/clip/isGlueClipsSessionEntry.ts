import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { isExactMidiClipDataActionSnapshot } from '#/modules/MIDI/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { isRecord } from '#/utils/structuralEquality';

import { type ClipGlueActionSnapshot } from '../../events/arrangementClipAppActions';
import { type Clip } from '../../models/Track';
import { isExactClipSnapshot } from '../../stores/isExactClipSnapshot';
import { isPlainMidiGlueClip } from '../../useCases/clipEditing/isPlainMidiGlueClip';
import { clipSatelliteStateCodec } from '../../useCases/timeOperations/clipSatelliteStateCodec';

import { hasFiniteNumbers } from './hasFiniteNumbers';

const PAYLOAD_KEYS = ['expected', 'replacement'] as const;
const SNAPSHOT_KEYS = ['trackId', 'clips', 'clipOrder', 'midi', 'clipSatellites', 'clipAutomationLanes'] as const;
const MIDI_SNAPSHOT_KEYS = ['clips', 'migratedAbsoluteNoteClipIds'] as const;
const MIDI_CLIP_ENTRY_KEYS = ['clipId', 'data'] as const;
const MIGRATED_IDS_KEYS = ['present', 'value'] as const;

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isDenseArray(value: unknown): value is unknown[] {
    if (!Array.isArray(value)) {
        return false;
    }
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
            return false;
        }
    }
    return true;
}

function isUniqueNonEmptyStringArray(value: unknown): value is string[] {
    return isDenseArray(value) && value.every(isNonEmptyString) && new Set(value).size === value.length;
}

function isValidGlueClips(value: unknown, trackId: string): value is Clip[] {
    if (!isDenseArray(value) || value.length === 0) {
        return false;
    }
    const seenIds = new Set<string>();
    for (const clip of value) {
        if (
            !isRecord(clip) ||
            !isNonEmptyString(clip.id) ||
            seenIds.has(clip.id) ||
            !isExactClipSnapshot(clip, clip.id, trackId) ||
            !isPlainMidiGlueClip(clip)
        ) {
            return false;
        }
        seenIds.add(clip.id);
    }
    return true;
}

function isValidMigratedIds(value: unknown): boolean {
    if (!isRecord(value) || !hasExactKeys(value, MIGRATED_IDS_KEYS) || typeof value.present !== 'boolean') {
        return false;
    }
    return isUniqueNonEmptyStringArray(value.value) && (value.present || value.value.length === 0);
}

function isValidMidiGlueSnapshot(value: unknown): boolean {
    if (!isRecord(value) || !hasExactKeys(value, MIDI_SNAPSHOT_KEYS)) {
        return false;
    }
    if (!isDenseArray(value.clips) || value.clips.length < 3) {
        return false;
    }
    const seenIds = new Set<string>();
    for (const entry of value.clips) {
        if (
            !isRecord(entry) ||
            !hasExactKeys(entry, MIDI_CLIP_ENTRY_KEYS) ||
            !isNonEmptyString(entry.clipId) ||
            seenIds.has(entry.clipId) ||
            !isExactMidiClipDataActionSnapshot(entry.data)
        ) {
            return false;
        }
        seenIds.add(entry.clipId);
    }
    return isValidMigratedIds(value.migratedAbsoluteNoteClipIds);
}

function isClipGlueActionSnapshot(value: unknown): value is ClipGlueActionSnapshot {
    if (!isRecord(value) || !hasExactKeys(value, SNAPSHOT_KEYS) || !isNonEmptyString(value.trackId)) {
        return false;
    }
    const trackId = value.trackId;
    if (!isValidGlueClips(value.clips, trackId) || !isUniqueNonEmptyStringArray(value.clipOrder)) {
        return false;
    }
    const clipIdSet = new Set(value.clips.map((clip) => clip.id));
    const clipOrderSet = new Set(value.clipOrder);
    if (!value.clips.every((clip) => clipOrderSet.has(clip.id))) {
        return false;
    }
    if (!isValidMidiGlueSnapshot(value.midi)) {
        return false;
    }
    const satellites = clipSatelliteStateCodec.decodeEntries(value.clipSatellites);
    if (satellites === null || new Set(satellites.map((item) => item.clipId)).size !== satellites.length) {
        return false;
    }
    if (!isExactAutomationLaneSnapshots(value.clipAutomationLanes)) {
        return false;
    }
    const lanesMatch = value.clipAutomationLanes.every(
        (lane) => lane.trackId === trackId && typeof lane.clipId === 'string' && clipIdSet.has(lane.clipId)
    );
    return lanesMatch && hasFiniteNumbers(value);
}

function hasSameIdSet(left: readonly string[], right: ReadonlySet<string>): boolean {
    return left.length === right.size && left.every((id) => right.has(id));
}

function clipOrderTransitionMatches(before: ClipGlueActionSnapshot, after: ClipGlueActionSnapshot): boolean {
    const gluedClip = after.clips[0];
    if (!gluedClip) {
        return false;
    }
    const sourceIdSet = new Set(before.clips.map((clip) => clip.id));
    const gluedId = gluedClip.id;
    if (sourceIdSet.has(gluedId) || before.clipOrder.includes(gluedId)) {
        return false;
    }
    let replaced = false;
    const expectedOrder: string[] = [];
    for (const id of before.clipOrder) {
        if (!sourceIdSet.has(id)) {
            expectedOrder.push(id);
        } else if (!replaced) {
            replaced = true;
            expectedOrder.push(gluedId);
        }
    }
    return replaced && jsonValuesEqual(expectedOrder, after.clipOrder);
}

type GlueMidiClipData = ClipGlueActionSnapshot['midi']['clips'][number]['data'];

function isAbsentMidiClipData(data: GlueMidiClipData): boolean {
    return (
        !data.notes.present &&
        data.notes.value.length === 0 &&
        !data.controlChanges.present &&
        data.controlChanges.value.length === 0 &&
        !data.pitchBends.present &&
        data.pitchBends.value.length === 0
    );
}

function midiGlueLifecycleMatches(
    before: ClipGlueActionSnapshot,
    after: ClipGlueActionSnapshot,
    sourceIdSet: ReadonlySet<string>,
    gluedId: string
): boolean {
    const gluedEntryBefore = before.midi.clips.find((item) => item.clipId === gluedId);
    if (!gluedEntryBefore || !isAbsentMidiClipData(gluedEntryBefore.data)) {
        return false;
    }
    if (before.midi.migratedAbsoluteNoteClipIds.value.includes(gluedId)) {
        return false;
    }
    const sourcesCleared = after.midi.clips
        .filter((item) => sourceIdSet.has(item.clipId))
        .every((item) => isAbsentMidiClipData(item.data));
    const sourcesNotMigrated = after.midi.migratedAbsoluteNoteClipIds.value.every((id) => !sourceIdSet.has(id));
    return sourcesCleared && sourcesNotMigrated;
}

function resolveGlueDirection(
    expected: ClipGlueActionSnapshot,
    replacement: ClipGlueActionSnapshot
): { before: ClipGlueActionSnapshot; after: ClipGlueActionSnapshot; gluedId: string } | null {
    if (expected.clips.length >= 2 && replacement.clips.length === 1 && replacement.clips[0]) {
        return { before: expected, after: replacement, gluedId: replacement.clips[0].id };
    }
    if (expected.clips.length === 1 && replacement.clips.length >= 2 && expected.clips[0]) {
        return { before: replacement, after: expected, gluedId: expected.clips[0].id };
    }
    return null;
}

function crossSnapshotInvariantsHold(expected: ClipGlueActionSnapshot, replacement: ClipGlueActionSnapshot): boolean {
    if (expected.trackId !== replacement.trackId) {
        return false;
    }
    const expectedMidiIds = expected.midi.clips.map((item) => item.clipId);
    const replacementMidiIds = replacement.midi.clips.map((item) => item.clipId);
    if (!jsonValuesEqual(expectedMidiIds, replacementMidiIds)) {
        return false;
    }
    const affectedSet = new Set(expectedMidiIds);
    const expectedSatIds = expected.clipSatellites.map((item) => item.clipId);
    const replacementSatIds = replacement.clipSatellites.map((item) => item.clipId);
    if (!jsonValuesEqual(expectedSatIds, replacementSatIds) || !hasSameIdSet(expectedSatIds, affectedSet)) {
        return false;
    }
    const direction = resolveGlueDirection(expected, replacement);
    if (!direction) {
        return false;
    }
    const sourceIdSet = new Set(direction.before.clips.map((clip) => clip.id));
    const unionIds = [...sourceIdSet, direction.gluedId];
    return (
        hasSameIdSet(unionIds, affectedSet) &&
        clipOrderTransitionMatches(direction.before, direction.after) &&
        midiGlueLifecycleMatches(direction.before, direction.after, sourceIdSet, direction.gluedId)
    );
}

export function isRestoreClipGlueStatePayload(payload: unknown): boolean {
    if (!isRecord(payload) || !hasExactKeys(payload, PAYLOAD_KEYS)) {
        return false;
    }
    if (!isClipGlueActionSnapshot(payload.expected) || !isClipGlueActionSnapshot(payload.replacement)) {
        return false;
    }
    return crossSnapshotInvariantsHold(payload.expected, payload.replacement);
}

function gluedClipMatchesSources(before: ClipGlueActionSnapshot, after: ClipGlueActionSnapshot): boolean {
    const sorted = before.clips.toSorted(
        (left, right) => left.startBeat - right.startBeat || left.id.localeCompare(right.id)
    );
    const first = sorted[0];
    const last = sorted.at(-1);
    const glued = after.clips[0];
    if (!first || !last || !glued) {
        return false;
    }
    const adjacent = sorted.every((clip, index) => index === 0 || sorted[index - 1]?.endBeat === clip.startBeat);
    return (
        adjacent &&
        glued.startBeat === first.startBeat &&
        glued.endBeat === last.endBeat &&
        glued.name === `${first.name} (glued)` &&
        glued.fadeInBeats === first.fadeInBeats &&
        glued.fadeOutBeats === last.fadeOutBeats &&
        glued.color === first.color
    );
}

type ValidGlueActionPayload = {
    clipIds: string[];
    targetClipId: string;
    expected: ClipGlueActionSnapshot;
    replacement: ClipGlueActionSnapshot;
};

const ACTION_KEYS = ['clipIds', 'targetClipId', 'expected', 'replacement'] as const;

function isValidGlueActionPayload(payload: Record<string, unknown>): payload is ValidGlueActionPayload {
    if (!hasExactKeys(payload, ACTION_KEYS)) {
        return false;
    }
    const { clipIds, targetClipId, expected, replacement } = payload;
    return (
        isUniqueNonEmptyStringArray(clipIds) &&
        clipIds.length >= 2 &&
        isNonEmptyString(targetClipId) &&
        !clipIds.includes(targetClipId) &&
        expected !== undefined &&
        replacement !== undefined
    );
}

function glueForwardMatchesSnapshots(
    clipIds: readonly string[],
    targetClipId: string,
    expected: ClipGlueActionSnapshot,
    replacement: ClipGlueActionSnapshot
): boolean {
    const clipIdSet = new Set(clipIds);
    return (
        expected.clips.length === clipIds.length &&
        expected.clips.every((clip) => clipIdSet.has(clip.id)) &&
        replacement.clips.length === 1 &&
        replacement.clips[0]?.id === targetClipId &&
        gluedClipMatchesSources(expected, replacement)
    );
}

export function isGlueClipsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'glueClips' ||
        entry.inverseAction?.type !== 'restoreClipGlueState' ||
        entry.redoAction?.type !== 'restoreClipGlueState' ||
        !isValidGlueActionPayload(entry.action.payload)
    ) {
        return false;
    }
    const { clipIds, targetClipId, expected, replacement } = entry.action.payload;
    if (
        !isRestoreClipGlueStatePayload(entry.inverseAction.payload) ||
        !isRestoreClipGlueStatePayload(entry.redoAction.payload)
    ) {
        return false;
    }
    const swapMatches =
        jsonValuesEqual(entry.inverseAction.payload, { expected: replacement, replacement: expected }) &&
        jsonValuesEqual(entry.redoAction.payload, { expected, replacement });
    return swapMatches && glueForwardMatchesSnapshots(clipIds, targetClipId, expected, replacement);
}
