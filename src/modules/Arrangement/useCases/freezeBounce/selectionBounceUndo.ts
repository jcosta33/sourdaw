import { getObjectId } from '@automerge/automerge';

import { runWithAutomergeStorageTransaction } from '#/infra/store/storage/createAutomergeStorage';
import { pushUndoEntry, REDO_NOT_APPLIED } from '#/modules/Command/useCases';
import {
    captureProjectRootIdentity,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    hasForeignPendingProjectWrites,
} from '#/modules/CrdtDocument/useCases';
import { getMidiStoreState, removeMidiClipData, restoreMidiClipData } from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type Clip, type TrackKind } from '../../models/Track';
import { trackStore } from '../../stores/trackStore';
import { getClipIdCensus } from '../clipEditing/getClipIdCensus';

const UNDO_LABEL = 'Bounce Selection';
const UNDO_CONFLICT_MESSAGE = 'Cannot undo "Bounce Selection": project state has changed';
const REDO_CONFLICT_MESSAGE = 'Cannot redo "Bounce Selection": project state has changed';

/** Frozen notes/CC/pitch-bend for one clip id; null when the key is absent. */
export type MidiClipDataSnapshot = {
    notes: readonly unknown[] | null;
    controlChanges: readonly unknown[] | null;
    pitchBends: readonly unknown[] | null;
};

type MidiClipObjectIds = {
    notes: string | null;
    cc: string | null;
    pitchBend: string | null;
};

export type SelectionBounceRawAuthority = {
    trackObjectId: string | null;
    beforeClipObjectIds: Map<string, string>;
    beforeMidiObjectIds: Map<string, MidiClipObjectIds>;
};

type SelectionBounceUndoInput = {
    trackId: string;
    targetTrackKind: TrackKind;
    rootIdentity: string;
    beforeOwnedClips: Clip[];
    afterOwnedClips: Clip[];
    beforeClipsOrder: string[];
    afterClipsOrder: string[];
    midiSnapshotsBefore: Map<string, MidiClipDataSnapshot>;
    midiSnapshotsAfter: Map<string, MidiClipDataSnapshot>;
    generatedMidiClipIds: string[];
    restoresBufferIds: string[];
    rawAuthority: SelectionBounceRawAuthority;
};

type RawClipOccurrence = {
    clip: Record<string, unknown>;
    location: 'active' | 'alternative' | 'ghost';
    trackId: unknown;
};

function readObjectIdString(value: unknown): string | null {
    if (typeof value !== 'object' || value === null) {
        return null;
    }
    const objectId = getObjectId(value);
    return typeof objectId === 'string' && objectId.length > 0 ? objectId : null;
}

function normalizeForComparison(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(normalizeForComparison);
    }
    if (isRecord(value)) {
        const normalized: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined) {
                normalized[key] = normalizeForComparison(entry);
            }
        }
        return normalized;
    }
    return value;
}

function normalizedValuesEqual(left: unknown, right: unknown): boolean {
    return valuesEqual(normalizeForComparison(left), normalizeForComparison(right));
}

function readRawTrackAuthority(trackId: string): {
    rawDoc: Record<string, unknown>;
    rawTracksNode: Record<string, unknown>;
    rawTrack: Record<string, unknown>;
    trackObjectId: string;
} | null {
    const rawDoc = getCrdtDoc<unknown>(DOC_PREFIX_ROOT);
    if (!isRecord(rawDoc) || !isRecord(rawDoc.tracks) || !Array.isArray(rawDoc.tracks.tracks)) {
        return null;
    }
    const matches = rawDoc.tracks.tracks.filter(
        (candidate): candidate is Record<string, unknown> => isRecord(candidate) && candidate.id === trackId
    );
    if (matches.length !== 1) {
        return null;
    }
    const rawTrack = matches[0]!;
    const trackObjectId = readObjectIdString(rawTrack);
    if (trackObjectId === null) {
        return null;
    }
    return { rawDoc, rawTracksNode: rawDoc.tracks, rawTrack, trackObjectId };
}

function captureClipObjectIds(rawTrack: Record<string, unknown>, clips: readonly Clip[]): Map<string, string> {
    const objectIds = new Map<string, string>();
    if (!Array.isArray(rawTrack.clips)) {
        return objectIds;
    }
    const ownedIds = new Set(clips.map((clip) => clip.id));
    for (const rawClip of rawTrack.clips) {
        if (!isRecord(rawClip) || typeof rawClip.id !== 'string' || !ownedIds.has(rawClip.id)) {
            continue;
        }
        const objectId = readObjectIdString(rawClip);
        if (objectId !== null) {
            objectIds.set(rawClip.id, objectId);
        }
    }
    return objectIds;
}

function captureMidiObjectIds(
    rawDoc: Record<string, unknown>,
    clipIds: readonly string[]
): Map<string, MidiClipObjectIds> {
    const objectIds = new Map<string, MidiClipObjectIds>();
    if (!isRecord(rawDoc.midi)) {
        return objectIds;
    }
    const rawMidi = rawDoc.midi;
    const notesByClipId = isRecord(rawMidi.notesByClipId) ? rawMidi.notesByClipId : undefined;
    const ccByClipId = isRecord(rawMidi.ccByClipId) ? rawMidi.ccByClipId : undefined;
    const pitchBendByClipId = isRecord(rawMidi.pitchBendByClipId) ? rawMidi.pitchBendByClipId : undefined;
    for (const clipId of clipIds) {
        objectIds.set(clipId, {
            notes: Array.isArray(notesByClipId?.[clipId]) ? readObjectIdString(notesByClipId[clipId]) : null,
            cc: Array.isArray(ccByClipId?.[clipId]) ? readObjectIdString(ccByClipId[clipId]) : null,
            pitchBend: Array.isArray(pitchBendByClipId?.[clipId])
                ? readObjectIdString(pitchBendByClipId[clipId])
                : null,
        });
    }
    return objectIds;
}

function collectRawClipCensus(
    rawTracksNode: Record<string, unknown>,
    clipIds: readonly string[]
): Map<string, RawClipOccurrence[]> {
    const requestedIds = new Set(clipIds);
    const census = new Map<string, RawClipOccurrence[]>(clipIds.map((clipId) => [clipId, []]));

    function record(rawClip: unknown, location: RawClipOccurrence['location'], trackId: unknown): void {
        if (!isRecord(rawClip) || typeof rawClip.id !== 'string' || !requestedIds.has(rawClip.id)) {
            return;
        }
        census.get(rawClip.id)!.push({ clip: rawClip, location, trackId });
    }

    const tracks = Array.isArray(rawTracksNode.tracks) ? rawTracksNode.tracks : [];
    for (const rawTrack of tracks) {
        if (!isRecord(rawTrack)) {
            continue;
        }
        if (Array.isArray(rawTrack.clips)) {
            for (const rawClip of rawTrack.clips) {
                record(rawClip, 'active', rawTrack.id);
            }
        }
        if (Array.isArray(rawTrack.alternatives)) {
            for (const alternative of rawTrack.alternatives) {
                if (!isRecord(alternative) || alternative.id === rawTrack.activeAlternativeId) {
                    continue;
                }
                if (Array.isArray(alternative.clips)) {
                    for (const rawClip of alternative.clips) {
                        record(rawClip, 'alternative', rawTrack.id);
                    }
                }
            }
        }
    }

    if (Array.isArray(rawTracksNode.ghostClips)) {
        for (const ghostClip of rawTracksNode.ghostClips) {
            record(ghostClip, 'ghost', isRecord(ghostClip) ? ghostClip.trackId : undefined);
        }
    }

    return census;
}

function isNullMidiSnapshot(snapshot: MidiClipDataSnapshot): boolean {
    return snapshot.notes === null && snapshot.controlChanges === null && snapshot.pitchBends === null;
}

function liveMidiClipMatchesSnapshot(clipId: string, expected: MidiClipDataSnapshot): boolean {
    const state = getMidiStoreState();
    if (!state) {
        return false;
    }
    const notes = state.notesByClipId[clipId] ?? null;
    const cc = state.ccByClipId[clipId] ?? null;
    const pitchBend = state.pitchBendByClipId[clipId] ?? null;
    return (
        normalizedValuesEqual(notes, expected.notes) &&
        normalizedValuesEqual(cc, expected.controlChanges) &&
        normalizedValuesEqual(pitchBend, expected.pitchBends)
    );
}

function rawMidiEntryMatches(
    rawMap: unknown,
    clipId: string,
    expectedArray: readonly unknown[] | null,
    expectedObjectId: string | null | undefined
): boolean {
    const rawEntry = isRecord(rawMap) ? rawMap[clipId] : undefined;
    if (expectedArray === null) {
        return rawEntry === undefined && (expectedObjectId === undefined || expectedObjectId === null);
    }
    if (!Array.isArray(rawEntry) || !normalizedValuesEqual(rawEntry, expectedArray)) {
        return false;
    }
    if (expectedObjectId !== undefined && expectedObjectId !== null) {
        return readObjectIdString(rawEntry) === expectedObjectId;
    }
    return true;
}

function rawMidiMatchesSnapshots({
    rawDoc,
    expectedSnapshots,
    expectedObjectIds,
    absentClipIds,
}: {
    rawDoc: Record<string, unknown>;
    expectedSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    expectedObjectIds: ReadonlyMap<string, MidiClipObjectIds>;
    absentClipIds: readonly string[];
}): boolean {
    if (expectedSnapshots.size === 0 && absentClipIds.length === 0) {
        return true;
    }
    const rawMidi = isRecord(rawDoc.midi) ? rawDoc.midi : null;
    if (!rawMidi) {
        for (const snapshot of expectedSnapshots.values()) {
            if (!isNullMidiSnapshot(snapshot)) {
                return false;
            }
        }
        return true;
    }
    for (const [clipId, expected] of expectedSnapshots) {
        const objectIds = expectedObjectIds.get(clipId);
        if (
            !rawMidiEntryMatches(rawMidi.notesByClipId, clipId, expected.notes, objectIds?.notes) ||
            !rawMidiEntryMatches(rawMidi.ccByClipId, clipId, expected.controlChanges, objectIds?.cc) ||
            !rawMidiEntryMatches(rawMidi.pitchBendByClipId, clipId, expected.pitchBends, objectIds?.pitchBend)
        ) {
            return false;
        }
    }
    for (const clipId of absentClipIds) {
        if (
            !rawMidiEntryMatches(rawMidi.notesByClipId, clipId, null, null) ||
            !rawMidiEntryMatches(rawMidi.ccByClipId, clipId, null, null) ||
            !rawMidiEntryMatches(rawMidi.pitchBendByClipId, clipId, null, null)
        ) {
            return false;
        }
    }
    return true;
}

function canReplayTransition({
    trackId,
    targetTrackKind,
    rootIdentity,
    expectedClips,
    absentClipIds,
    expectedMidiSnapshots,
    absentMidiClipIds,
    trackObjectId,
    expectedClipObjectIds,
    expectedMidiObjectIds,
}: {
    trackId: string;
    targetTrackKind: TrackKind;
    rootIdentity: string;
    expectedClips: readonly Clip[];
    absentClipIds: readonly string[];
    expectedMidiSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    absentMidiClipIds: readonly string[];
    trackObjectId: string | null;
    expectedClipObjectIds: ReadonlyMap<string, string>;
    expectedMidiObjectIds: ReadonlyMap<string, MidiClipObjectIds>;
}): boolean {
    const liveTrackState = trackStore.value;
    if (!liveTrackState) {
        return false;
    }
    if (captureProjectRootIdentity() !== rootIdentity || hasForeignPendingProjectWrites()) {
        return false;
    }

    const matchingTracks = liveTrackState.tracks.filter((candidate) => candidate.id === trackId);
    if (matchingTracks.length !== 1 || matchingTracks[0]!.kind !== targetTrackKind) {
        return false;
    }

    const relevantClipIds = [...expectedClips.map((clip) => clip.id), ...absentClipIds];
    const census = getClipIdCensus({ clipIds: relevantClipIds, state: liveTrackState });

    for (const expectedClip of expectedClips) {
        const occurrences = census.get(expectedClip.id) ?? [];
        if (
            occurrences.length !== 1 ||
            occurrences[0]!.location !== 'active' ||
            occurrences[0]!.trackId !== trackId ||
            !normalizedValuesEqual(occurrences[0]!.clip, expectedClip)
        ) {
            return false;
        }
    }
    for (const absentId of absentClipIds) {
        if ((census.get(absentId) ?? []).length > 0) {
            return false;
        }
    }

    const nullMidiSnapshot: MidiClipDataSnapshot = { notes: null, controlChanges: null, pitchBends: null };
    for (const [clipId, expectedSnapshot] of expectedMidiSnapshots) {
        if (!liveMidiClipMatchesSnapshot(clipId, expectedSnapshot)) {
            return false;
        }
    }
    for (const absentMidiClipId of absentMidiClipIds) {
        if (!liveMidiClipMatchesSnapshot(absentMidiClipId, nullMidiSnapshot)) {
            return false;
        }
    }

    if (trackObjectId !== null) {
        const authority = readRawTrackAuthority(trackId);
        if (
            !authority ||
            authority.trackObjectId !== trackObjectId ||
            authority.rawTrack.kind !== targetTrackKind ||
            !Array.isArray(authority.rawTrack.clips)
        ) {
            return false;
        }
        const rawCensus = collectRawClipCensus(authority.rawTracksNode, relevantClipIds);
        for (const expectedClip of expectedClips) {
            const occurrences = rawCensus.get(expectedClip.id) ?? [];
            if (
                occurrences.length !== 1 ||
                occurrences[0]!.location !== 'active' ||
                occurrences[0]!.trackId !== trackId ||
                !normalizedValuesEqual(occurrences[0]!.clip, expectedClip)
            ) {
                return false;
            }
            const expectedObjectId = expectedClipObjectIds.get(expectedClip.id);
            if (expectedObjectId !== undefined && readObjectIdString(occurrences[0]!.clip) !== expectedObjectId) {
                return false;
            }
        }
        for (const absentId of absentClipIds) {
            if ((rawCensus.get(absentId) ?? []).length > 0) {
                return false;
            }
        }
        if (
            !rawMidiMatchesSnapshots({
                rawDoc: authority.rawDoc,
                expectedSnapshots: expectedMidiSnapshots,
                expectedObjectIds: expectedMidiObjectIds,
                absentClipIds: absentMidiClipIds,
            })
        ) {
            return false;
        }
    }

    return true;
}

/**
 * Reinstate a frozen snapshot: an all-null snapshot means the clip had no
 * MIDI data at capture time, so any entries written since are removed
 * (restoreMidiClipData's nulls mean "leave as-is", never delete).
 */
function applyMidiClipDataSnapshot(clipId: string, snapshot: MidiClipDataSnapshot): void {
    if (isNullMidiSnapshot(snapshot)) {
        removeMidiClipData([clipId]);
        return;
    }
    restoreMidiClipData({
        clipId,
        notesSnapshot: snapshot.notes ? structuredClone(snapshot.notes) : null,
        controlChangeSnapshot: snapshot.controlChanges ? structuredClone(snapshot.controlChanges) : null,
        pitchBendSnapshot: snapshot.pitchBends ? structuredClone(snapshot.pitchBends) : null,
    });
}

function replaceOwnedClips({
    currentClips,
    removeClipIds,
    insertClips,
    clipOrder,
}: {
    currentClips: readonly Clip[];
    removeClipIds: ReadonlySet<string>;
    insertClips: readonly Clip[];
    clipOrder: readonly string[];
}): Clip[] {
    const firstRemovedIndex = currentClips.findIndex((clip) => removeClipIds.has(clip.id));
    const fallbackAnchor = firstRemovedIndex === -1 ? currentClips.length : firstRemovedIndex;
    const clips = currentClips.filter((clip) => !removeClipIds.has(clip.id));
    const insertById = new Map(insertClips.map((clip) => [clip.id, clip]));
    let insertedCount = 0;

    for (const clipId of clipOrder) {
        const clipToInsert = insertById.get(clipId);
        if (!clipToInsert) {
            continue;
        }
        const orderIndex = clipOrder.indexOf(clipId);
        const precedingId = clipOrder
            .slice(0, orderIndex)
            .toReversed()
            .find((candidateId) => clips.some((clip) => clip.id === candidateId));
        const followingId = clipOrder
            .slice(orderIndex + 1)
            .find((candidateId) => clips.some((clip) => clip.id === candidateId));

        let insertionIndex: number;
        if (precedingId !== undefined) {
            insertionIndex = clips.findIndex((clip) => clip.id === precedingId) + 1;
        } else if (followingId !== undefined) {
            insertionIndex = clips.findIndex((clip) => clip.id === followingId);
        } else {
            insertionIndex = Math.min(fallbackAnchor + insertedCount, clips.length);
        }

        clips.splice(insertionIndex, 0, structuredClone(clipToInsert));
        insertedCount += 1;
    }

    return clips;
}

function applyTransitionTransaction(write: () => void): void {
    const transaction = runWithAutomergeStorageTransaction(undefined, write);
    if (transaction.status === 'threw') {
        transaction.abort();
        throw transaction.error;
    }
    try {
        transaction.commit();
    } catch (error) {
        transaction.abort();
        throw error;
    }
}

export function pushSelectionBounceUndo({
    trackId,
    targetTrackKind,
    rootIdentity,
    beforeOwnedClips,
    afterOwnedClips,
    beforeClipsOrder,
    afterClipsOrder,
    midiSnapshotsBefore,
    midiSnapshotsAfter,
    generatedMidiClipIds,
    restoresBufferIds,
    rawAuthority,
}: SelectionBounceUndoInput): void {
    const beforeOwnedClipIds = new Set(beforeOwnedClips.map((clip) => clip.id));
    const afterOwnedClipIds = new Set(afterOwnedClips.map((clip) => clip.id));
    const removedBeforeClipIds = beforeOwnedClips.map((clip) => clip.id).filter((id) => !afterOwnedClipIds.has(id));
    const addedAfterClipIds = afterOwnedClips.map((clip) => clip.id).filter((id) => !beforeOwnedClipIds.has(id));
    const hasMidiChanges =
        midiSnapshotsBefore.size > 0 || midiSnapshotsAfter.size > 0 || generatedMidiClipIds.length > 0;

    const { trackObjectId } = rawAuthority;
    let beforeClipObjectIds = new Map(rawAuthority.beforeClipObjectIds);
    let beforeMidiObjectIds = new Map(rawAuthority.beforeMidiObjectIds);
    let afterClipObjectIds = new Map<string, string>();
    let afterMidiObjectIds = new Map<string, MidiClipObjectIds>();

    if (trackObjectId !== null) {
        const postCommitAuthority = readRawTrackAuthority(trackId);
        if (postCommitAuthority && postCommitAuthority.trackObjectId === trackObjectId) {
            afterClipObjectIds = captureClipObjectIds(postCommitAuthority.rawTrack, afterOwnedClips);
            if (hasMidiChanges) {
                afterMidiObjectIds = captureMidiObjectIds(postCommitAuthority.rawDoc, [...midiSnapshotsAfter.keys()]);
            }
        }
    }

    pushUndoEntry(
        UNDO_LABEL,
        () => {
            if (!trackStore.value) {
                return;
            }
            if (
                !canReplayTransition({
                    trackId,
                    targetTrackKind,
                    rootIdentity,
                    expectedClips: afterOwnedClips,
                    absentClipIds: removedBeforeClipIds,
                    expectedMidiSnapshots: midiSnapshotsAfter,
                    absentMidiClipIds: [],
                    trackObjectId,
                    expectedClipObjectIds: afterClipObjectIds,
                    expectedMidiObjectIds: afterMidiObjectIds,
                })
            ) {
                notifyUser(UNDO_CONFLICT_MESSAGE, 'warning');
                return;
            }

            applyTransitionTransaction(() => {
                const currentTrackState = trackStore.value;
                if (!currentTrackState) {
                    return;
                }
                const updatedTracks = currentTrackState.tracks.map((candidate) => {
                    if (candidate.id !== trackId) {
                        return candidate;
                    }
                    return {
                        ...candidate,
                        clips: replaceOwnedClips({
                            currentClips: candidate.clips,
                            removeClipIds: afterOwnedClipIds,
                            insertClips: beforeOwnedClips,
                            clipOrder: beforeClipsOrder,
                        }),
                    };
                });
                trackStore.set({ ...currentTrackState, tracks: updatedTracks });

                for (const [clipId, snapshot] of midiSnapshotsBefore) {
                    applyMidiClipDataSnapshot(clipId, snapshot);
                }
                if (generatedMidiClipIds.length > 0) {
                    removeMidiClipData(generatedMidiClipIds);
                }
            });

            if (trackObjectId !== null) {
                const postUndoAuthority = readRawTrackAuthority(trackId);
                if (postUndoAuthority && postUndoAuthority.trackObjectId === trackObjectId) {
                    beforeClipObjectIds = captureClipObjectIds(postUndoAuthority.rawTrack, beforeOwnedClips);
                    if (hasMidiChanges) {
                        beforeMidiObjectIds = captureMidiObjectIds(postUndoAuthority.rawDoc, [
                            ...midiSnapshotsBefore.keys(),
                        ]);
                    }
                }
            }
        },
        () => {
            if (!trackStore.value) {
                return REDO_NOT_APPLIED;
            }
            if (
                !canReplayTransition({
                    trackId,
                    targetTrackKind,
                    rootIdentity,
                    expectedClips: beforeOwnedClips,
                    absentClipIds: addedAfterClipIds,
                    expectedMidiSnapshots: midiSnapshotsBefore,
                    absentMidiClipIds: generatedMidiClipIds,
                    trackObjectId,
                    expectedClipObjectIds: beforeClipObjectIds,
                    expectedMidiObjectIds: beforeMidiObjectIds,
                })
            ) {
                notifyUser(REDO_CONFLICT_MESSAGE, 'warning');
                return REDO_NOT_APPLIED;
            }

            applyTransitionTransaction(() => {
                const currentTrackState = trackStore.value;
                if (!currentTrackState) {
                    return;
                }
                const updatedTracks = currentTrackState.tracks.map((candidate) => {
                    if (candidate.id !== trackId) {
                        return candidate;
                    }
                    return {
                        ...candidate,
                        clips: replaceOwnedClips({
                            currentClips: candidate.clips,
                            removeClipIds: beforeOwnedClipIds,
                            insertClips: afterOwnedClips,
                            clipOrder: afterClipsOrder,
                        }),
                    };
                });
                trackStore.set({ ...currentTrackState, tracks: updatedTracks });

                for (const [clipId, snapshot] of midiSnapshotsAfter) {
                    applyMidiClipDataSnapshot(clipId, snapshot);
                }
            });

            if (trackObjectId !== null) {
                const postRedoAuthority = readRawTrackAuthority(trackId);
                if (postRedoAuthority && postRedoAuthority.trackObjectId === trackObjectId) {
                    afterClipObjectIds = captureClipObjectIds(postRedoAuthority.rawTrack, afterOwnedClips);
                    if (hasMidiChanges) {
                        afterMidiObjectIds = captureMidiObjectIds(postRedoAuthority.rawDoc, [
                            ...midiSnapshotsAfter.keys(),
                        ]);
                    }
                }
            }

            return undefined;
        },
        { restoresBufferIds }
    );
}
