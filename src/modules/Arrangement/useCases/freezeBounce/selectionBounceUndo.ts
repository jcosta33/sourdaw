import { runWithAutomergeStorageTransaction } from '#/infra/store/storage/createAutomergeStorage';
import { pushUndoEntry, REDO_NOT_APPLIED, UNDO_CONFLICT } from '#/modules/Command/useCases';
import { removeMidiClipData, restoreMidiClipData } from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip, type TrackKind } from '../../models/Track';
import { trackStore } from '../../stores/trackStore';

import {
    canReplaySelectionBounceTransition,
    type MidiClipDataSnapshot,
    type ReplayAuthority,
} from './canReplaySelectionBounceTransition';
import {
    captureSelectionBounceRawAuthority,
    type SelectionBounceRawAuthority,
} from './captureSelectionBounceRawAuthority';

export type { MidiClipDataSnapshot };

const UNDO_LABEL = 'Bounce Selection';
const REDO_CONFLICT_MESSAGE = 'Cannot redo "Bounce Selection": project state has changed';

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

/**
 * Reinstate a frozen snapshot: an all-null snapshot means the clip had no
 * MIDI data at capture time, so any entries written since are removed
 * (restoreMidiClipData's nulls mean "leave as-is", never delete).
 */
function applyMidiClipDataSnapshot(clipId: string, snapshot: MidiClipDataSnapshot): void {
    if (snapshot.notes === null && snapshot.controlChanges === null && snapshot.pitchBends === null) {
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

function findClipInsertionIndex({
    clips,
    clipOrder,
    clipId,
    fallbackIndex,
}: {
    clips: readonly Clip[];
    clipOrder: readonly string[];
    clipId: string;
    fallbackIndex: number;
}): number {
    const existingIds = new Set(clips.map((clip) => clip.id));
    const orderIndex = clipOrder.indexOf(clipId);
    for (let index = orderIndex - 1; index >= 0; index -= 1) {
        const precedingId = clipOrder.at(index);
        if (precedingId !== undefined && existingIds.has(precedingId)) {
            return clips.findIndex((clip) => clip.id === precedingId) + 1;
        }
    }
    for (let index = orderIndex + 1; index < clipOrder.length; index += 1) {
        const followingId = clipOrder.at(index);
        if (followingId !== undefined && existingIds.has(followingId)) {
            return clips.findIndex((clip) => clip.id === followingId);
        }
    }
    return fallbackIndex;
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
        const insertionIndex = findClipInsertionIndex({
            clips,
            clipOrder,
            clipId,
            fallbackIndex: Math.min(fallbackAnchor + insertedCount, clips.length),
        });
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

function applySelectionBounceTrackUpdate({
    trackId,
    removeClipIds,
    insertClips,
    clipOrder,
}: {
    trackId: string;
    removeClipIds: ReadonlySet<string>;
    insertClips: readonly Clip[];
    clipOrder: readonly string[];
}): void {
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
                removeClipIds,
                insertClips,
                clipOrder,
            }),
        };
    });
    trackStore.set({ ...currentTrackState, tracks: updatedTracks });
}

function refreshRawAuthority({
    trackId,
    trackObjectId,
    clips,
    midiClipIds,
}: {
    trackId: string;
    trackObjectId: string | null;
    clips: readonly Clip[];
    midiClipIds: readonly string[];
}): ReplayAuthority {
    if (trackObjectId === null) {
        return { clipObjectIds: new Map(), midiObjectIds: new Map() };
    }
    const snapshot = captureSelectionBounceRawAuthority({
        trackId,
        expectedTrackObjectId: trackObjectId,
        clips,
        midiClipIds,
    });
    return { clipObjectIds: snapshot.clipObjectIds, midiObjectIds: snapshot.midiObjectIds };
}

function commitSelectionBounceReplay({
    trackId,
    trackObjectId,
    removeClipIds,
    insertClips,
    clipOrder,
    midiSnapshots,
    removeMidiClipIds,
    hasMidiChanges,
}: {
    trackId: string;
    trackObjectId: string | null;
    removeClipIds: ReadonlySet<string>;
    insertClips: readonly Clip[];
    clipOrder: readonly string[];
    midiSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    removeMidiClipIds: readonly string[];
    hasMidiChanges: boolean;
}): ReplayAuthority {
    applyTransitionTransaction(() => {
        applySelectionBounceTrackUpdate({ trackId, removeClipIds, insertClips, clipOrder });
        for (const [clipId, snapshot] of midiSnapshots) {
            applyMidiClipDataSnapshot(clipId, snapshot);
        }
        if (removeMidiClipIds.length > 0) {
            removeMidiClipData([...removeMidiClipIds]);
        }
    });

    return refreshRawAuthority({
        trackId,
        trackObjectId,
        clips: insertClips,
        midiClipIds: hasMidiChanges ? [...midiSnapshots.keys()] : [],
    });
}

type SelectionBounceReplayContext = {
    trackId: string;
    targetTrackKind: TrackKind;
    rootIdentity: string;
    beforeOwnedClips: Clip[];
    afterOwnedClips: Clip[];
    beforeOwnedClipIds: ReadonlySet<string>;
    afterOwnedClipIds: ReadonlySet<string>;
    removedBeforeClipIds: string[];
    addedAfterClipIds: string[];
    beforeClipsOrder: string[];
    afterClipsOrder: string[];
    midiSnapshotsBefore: Map<string, MidiClipDataSnapshot>;
    midiSnapshotsAfter: Map<string, MidiClipDataSnapshot>;
    generatedMidiClipIds: string[];
    hasMidiChanges: boolean;
    trackObjectId: string | null;
    beforeAuthority: ReplayAuthority;
    afterAuthority: ReplayAuthority;
};

function createUndoCallback(context: SelectionBounceReplayContext): () => unknown {
    return () => {
        if (
            !trackStore.value ||
            !canReplaySelectionBounceTransition({
                trackId: context.trackId,
                targetTrackKind: context.targetTrackKind,
                rootIdentity: context.rootIdentity,
                expectedClips: context.afterOwnedClips,
                absentClipIds: context.removedBeforeClipIds,
                expectedMidiSnapshots: context.midiSnapshotsAfter,
                absentMidiClipIds: [],
                trackObjectId: context.trackObjectId,
                authority: context.afterAuthority,
            })
        ) {
            return UNDO_CONFLICT;
        }

        context.beforeAuthority = commitSelectionBounceReplay({
            trackId: context.trackId,
            trackObjectId: context.trackObjectId,
            removeClipIds: context.afterOwnedClipIds,
            insertClips: context.beforeOwnedClips,
            clipOrder: context.beforeClipsOrder,
            midiSnapshots: context.midiSnapshotsBefore,
            removeMidiClipIds: context.generatedMidiClipIds,
            hasMidiChanges: context.hasMidiChanges,
        });
        return undefined;
    };
}

function createRedoCallback(context: SelectionBounceReplayContext): () => unknown {
    return () => {
        if (!trackStore.value) {
            return REDO_NOT_APPLIED;
        }
        if (
            !canReplaySelectionBounceTransition({
                trackId: context.trackId,
                targetTrackKind: context.targetTrackKind,
                rootIdentity: context.rootIdentity,
                expectedClips: context.beforeOwnedClips,
                absentClipIds: context.addedAfterClipIds,
                expectedMidiSnapshots: context.midiSnapshotsBefore,
                absentMidiClipIds: context.generatedMidiClipIds,
                trackObjectId: context.trackObjectId,
                authority: context.beforeAuthority,
            })
        ) {
            notifyUser(REDO_CONFLICT_MESSAGE, 'warning');
            return REDO_NOT_APPLIED;
        }

        context.afterAuthority = commitSelectionBounceReplay({
            trackId: context.trackId,
            trackObjectId: context.trackObjectId,
            removeClipIds: context.beforeOwnedClipIds,
            insertClips: context.afterOwnedClips,
            clipOrder: context.afterClipsOrder,
            midiSnapshots: context.midiSnapshotsAfter,
            removeMidiClipIds: [],
            hasMidiChanges: context.hasMidiChanges,
        });
        return undefined;
    };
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

    const context: SelectionBounceReplayContext = {
        trackId,
        targetTrackKind,
        rootIdentity,
        beforeOwnedClips,
        afterOwnedClips,
        beforeOwnedClipIds,
        afterOwnedClipIds,
        removedBeforeClipIds,
        addedAfterClipIds,
        beforeClipsOrder,
        afterClipsOrder,
        midiSnapshotsBefore,
        midiSnapshotsAfter,
        generatedMidiClipIds,
        hasMidiChanges,
        trackObjectId,
        beforeAuthority: {
            clipObjectIds: new Map(rawAuthority.clipObjectIds),
            midiObjectIds: new Map(rawAuthority.midiObjectIds),
        },
        afterAuthority: refreshRawAuthority({
            trackId,
            trackObjectId,
            clips: afterOwnedClips,
            midiClipIds: hasMidiChanges ? [...midiSnapshotsAfter.keys()] : [],
        }),
    };

    pushUndoEntry(UNDO_LABEL, createUndoCallback(context), createRedoCallback(context), { restoresBufferIds });
}
