import { pushUndoEntry, REDO_NOT_APPLIED, UNDO_CONFLICT } from '#/modules/Command/useCases';
import { captureProjectRootIdentity, hasForeignPendingProjectWrites } from '#/modules/CrdtDocument/useCases';
import { removeMidiClipData, restoreMidiClipData } from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type Clip, type TrackKind } from '../../models/Track';
import { trackStore } from '../../stores/trackStore';
import { applyTakeReKeyTransitions } from '../comping/applyTakeReKeyTransitions';
import { removeTakesForClips } from '../comping/removeTakesForClips';
import { restoreTakeReKeyTransitions } from '../comping/restoreTakeReKeyTransitions';
import { restoreTakesForClip } from '../comping/restoreTakesForClip';
import { type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';

import {
    canReplaySelectionBounceTransition,
    type MidiClipDataSnapshot,
    type ReplayAuthority,
} from './canReplaySelectionBounceTransition';
import {
    captureSelectionBounceRawAuthority,
    type MidiClipObjectIds,
    type SelectionBounceRawAuthority,
} from './captureSelectionBounceRawAuthority';
import { runBounceAutomergeTransaction } from './runBounceAutomergeTransaction';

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
    removedTakeClipIds?: readonly string[];
    retiredTakeLanes?: readonly RetiredTakeLaneSnapshot[];
    reKeyedTakeLanes?: readonly TakeReKeyLaneTransition[];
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
    applyTakeLanes,
}: {
    trackId: string;
    trackObjectId: string | null;
    removeClipIds: ReadonlySet<string>;
    insertClips: readonly Clip[];
    clipOrder: readonly string[];
    midiSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    removeMidiClipIds: readonly string[];
    hasMidiChanges: boolean;
    applyTakeLanes: () => void;
}): ReplayAuthority {
    runBounceAutomergeTransaction(() => {
        applySelectionBounceTrackUpdate({ trackId, removeClipIds, insertClips, clipOrder });
        for (const [clipId, snapshot] of midiSnapshots) {
            applyMidiClipDataSnapshot(clipId, snapshot);
        }
        if (removeMidiClipIds.length > 0) {
            removeMidiClipData([...removeMidiClipIds]);
        }
        applyTakeLanes();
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
    removedTakeClipIds: readonly string[];
    retiredTakeLanes: readonly RetiredTakeLaneSnapshot[];
    reKeyedTakeLanes: readonly TakeReKeyLaneTransition[];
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
            applyTakeLanes: () => {
                restoreTakesForClip(context.retiredTakeLanes);
                restoreTakeReKeyTransitions(context.reKeyedTakeLanes);
            },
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
            applyTakeLanes: () => {
                removeTakesForClips(context.removedTakeClipIds);
                applyTakeReKeyTransitions(context.reKeyedTakeLanes);
            },
        });
        return undefined;
    };
}

const MIDI_SLOT_MAPPINGS = [
    ['notes', 'notes'],
    ['cc', 'controlChanges'],
    ['pitchBend', 'pitchBends'],
] as const;

function shouldRebindObjectId(beforeId: string | null, expectedId: string | null, afterId: string | null): boolean {
    return (
        expectedId !== null &&
        (beforeId === null || beforeId === expectedId) &&
        afterId !== null &&
        afterId !== beforeId
    );
}

function rebindClipAuthority(
    authority: ReplayAuthority,
    expectedClips: readonly Clip[],
    before: SelectionBounceRawAuthority,
    after: SelectionBounceRawAuthority
): void {
    for (const clip of expectedClips) {
        const expectedId = authority.clipObjectIds.get(clip.id) ?? null;
        const beforeId = before.clipObjectIds.get(clip.id) ?? null;
        const afterId = after.clipObjectIds.get(clip.id) ?? null;
        if (afterId !== null && shouldRebindObjectId(beforeId, expectedId, afterId)) {
            authority.clipObjectIds.set(clip.id, afterId);
        }
    }
}

function rebindMidiClipSlots(
    expectedMidi: MidiClipObjectIds,
    expectedSnapshot: MidiClipDataSnapshot,
    beforeMidi: MidiClipObjectIds | undefined,
    afterMidi: MidiClipObjectIds | undefined
): void {
    for (const [slotKey, snapshotKey] of MIDI_SLOT_MAPPINGS) {
        if (expectedSnapshot[snapshotKey] === null) {
            continue;
        }
        const afterSlotId = afterMidi?.[slotKey] ?? null;
        if (
            afterSlotId !== null &&
            shouldRebindObjectId(beforeMidi?.[slotKey] ?? null, expectedMidi[slotKey], afterSlotId)
        ) {
            expectedMidi[slotKey] = afterSlotId;
        }
    }
}

function rebindMidiAuthority(
    authority: ReplayAuthority,
    expectedMidiSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>,
    before: SelectionBounceRawAuthority,
    after: SelectionBounceRawAuthority
): void {
    for (const [clipId, expectedSnapshot] of expectedMidiSnapshots) {
        const expectedMidi = authority.midiObjectIds.get(clipId);
        if (!expectedMidi) {
            continue;
        }
        rebindMidiClipSlots(
            expectedMidi,
            expectedSnapshot,
            before.midiObjectIds.get(clipId),
            after.midiObjectIds.get(clipId)
        );
    }
}

function rebindAuthority({
    authority,
    expectedClips,
    expectedMidiSnapshots,
    before,
    after,
}: {
    authority: ReplayAuthority;
    expectedClips: readonly Clip[];
    expectedMidiSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    before: SelectionBounceRawAuthority;
    after: SelectionBounceRawAuthority;
}): void {
    rebindClipAuthority(authority, expectedClips, before, after);
    rebindMidiAuthority(authority, expectedMidiSnapshots, before, after);
}

function createSiblingReplayObserver(context: SelectionBounceReplayContext): () => (() => void) | undefined {
    const ownedClips = [...context.beforeOwnedClips, ...context.afterOwnedClips];
    const midiClipIds: string[] = [];
    if (context.hasMidiChanges) {
        midiClipIds.push(...new Set([...context.midiSnapshotsBefore.keys(), ...context.midiSnapshotsAfter.keys()]));
    }
    function capture(): SelectionBounceRawAuthority {
        return captureSelectionBounceRawAuthority({
            trackId: context.trackId,
            clips: ownedClips,
            midiClipIds,
        });
    }

    return () => {
        if (context.trackObjectId === null || captureProjectRootIdentity() !== context.rootIdentity) {
            return undefined;
        }
        const before = capture();
        return () => {
            if (captureProjectRootIdentity() !== context.rootIdentity || hasForeignPendingProjectWrites()) {
                return;
            }
            const after = capture();
            if (after.trackObjectId === null) {
                return;
            }
            if (after.trackObjectId !== before.trackObjectId) {
                if (before.trackObjectId !== null && before.trackObjectId !== context.trackObjectId) {
                    return;
                }
                context.trackObjectId = after.trackObjectId;
            } else if (after.trackObjectId !== context.trackObjectId) {
                return;
            }
            rebindAuthority({
                authority: context.beforeAuthority,
                expectedClips: context.beforeOwnedClips,
                expectedMidiSnapshots: context.midiSnapshotsBefore,
                before,
                after,
            });
            rebindAuthority({
                authority: context.afterAuthority,
                expectedClips: context.afterOwnedClips,
                expectedMidiSnapshots: context.midiSnapshotsAfter,
                before,
                after,
            });
        };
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
    removedTakeClipIds = [],
    retiredTakeLanes = [],
    reKeyedTakeLanes = [],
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
        removedTakeClipIds,
        retiredTakeLanes,
        reKeyedTakeLanes,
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

    pushUndoEntry(UNDO_LABEL, createUndoCallback(context), createRedoCallback(context), {
        restoresBufferIds,
        prepareSiblingReplay: createSiblingReplayObserver(context),
    });
}
