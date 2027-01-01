import { continuesLoopingMidiPhase, loopingMidiLengthEntry, shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';

import { type Clip, type Track } from '../../models/Track';
import { type TrackState } from '../../repositories/track/getTrackState';
import { type MarkerStoreState } from '../../stores/markerStore';
import { cutEdgeFadeEntry } from '../clipEditing/cutEdgeFadeEntry';
import { prepareAudioClipCutFields } from '../clipEditing/prepareAudioClipCutFields';
import { stripCutEdgeMicroFades } from '../clipEditing/stripCutEdgeMicroFades';

import { deletedRightContentEntry } from './deletedRightContentEntry';
import { globalTimeOperationClipIdentity } from './globalTimeOperationClipIdentity';
import {
    type ClipReplayIdentity,
    type DeleteGlobalTimeOperation,
    type DuplicateGlobalTimeOperation,
    type GlobalTimeOperation,
    type InsertGlobalTimeOperation,
    type NormalizedOwner,
} from './globalTimeOperationInput';
import { insertAudioSplitHelpers, type SplitAudioInsertRecord } from './insertAudioSplitHelpers';
import { planMidiDeleteSplit } from './planMidiDeleteSplit';
import { prepareGlobalTimeOperationMarkers } from './prepareGlobalTimeOperationMarkers';
import { timeOperationAlternativeOwners } from './timeOperationAlternativeOwners';
import { type MidiSplitOperation } from './timeOperationDependencies';

export type PlannedLocalState = {
    trackState: TrackState;
    markerState: MarkerStoreState;
    clipIdentities: readonly ClipReplayIdentity[];
    splitAudioClips: readonly SplitAudioInsertRecord[];
    midiOperation:
        | InsertGlobalTimeOperation
        | (DeleteGlobalTimeOperation & {
              splits: readonly MidiSplitOperation[];
              removeClipIds: readonly string[];
          })
        | (DuplicateGlobalTimeOperation & {
              copies: readonly { sourceClipId: string; newClipId: string }[];
          });
};

export type PrepareGlobalTimeOperationStateInput = {
    trackState: TrackState;
    markerState: MarkerStoreState;
    owners: readonly NormalizedOwner[];
    operation: GlobalTimeOperation;
    clipIdentities: readonly ClipReplayIdentity[];
};

type DeletedTrackClipContext = {
    ownerId: string;
    operation: DeleteGlobalTimeOperation;
    duration: number;
    identityIndex: ReadonlyMap<string, ClipReplayIdentity>;
    splits: MidiSplitOperation[];
    removeClipIds: string[];
    clips: Clip[];
};

type DeletedClipStep = { changed: boolean };

function planClipAfterDelete(clip: Clip, context: DeletedTrackClipContext): DeletedClipStep | null {
    const source = prepareAudioClipCutFields(clip, clip.startBeat, -context.duration);
    if (!source) {
        return null;
    }
    context.clips.push({
        ...clip,
        startBeat: clip.startBeat - context.duration,
        endBeat: clip.endBeat - context.duration,
        // The whole clip relocates ahead of the deleted range
        // without touching its content offset; the loop anchor
        // rides the same delta (#4988). Unanchored clips keep the
        // key absent — the inverse plan's snapshot is compared
        // structurally against the normalized live state.
        ...shiftLoopOriginEntry(clip, -context.duration),
        ...source,
    });
    return { changed: true };
}

function planSpanningDeletedClip(clip: Clip, context: DeletedTrackClipContext): DeletedClipStep | null {
    const operation = context.operation;
    const duration = context.duration;
    const leftSource = prepareAudioClipCutFields(clip, clip.startBeat, 0);
    const rightSource = prepareAudioClipCutFields(clip, operation.endBeat, -duration);
    if (!leftSource || !rightSource) {
        return null;
    }
    const identity = globalTimeOperationClipIdentity.getClipIdentity(
        context.identityIndex,
        'delete-right',
        context.ownerId,
        clip.id
    );
    // The fragment anchor follows the basis it creates (#4988):
    // `deletedRightContentEntry`. A looping MIDI source keeps its
    // whole loop on both fragments, each with the loop length the
    // source played.
    const left = {
        ...clip,
        endBeat: operation.startBeat,
        name: `${clip.name} (L)`,
        ...cutEdgeFadeEntry({ start: false, end: true }),
        ...loopingMidiLengthEntry(clip),
        ...leftSource,
    };
    const right = {
        ...clip,
        id: identity.targetClipId,
        startBeat: operation.startBeat,
        endBeat: clip.endBeat - duration,
        name: `${clip.name} (R)`,
        audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (operation.endBeat - clip.startBeat),
        ...deletedRightContentEntry(clip, operation),
        ...rightSource,
    };
    context.clips.push(
        stripCutEdgeMicroFades(left, { start: false, end: true }),
        stripCutEdgeMicroFades(right, { start: true, end: false })
    );
    const midiSplit = planMidiDeleteSplit({
        trackId: context.ownerId,
        clip,
        newClipId: identity.targetClipId,
        splitTimelineBeat: operation.endBeat,
        discardBeforeTimelineBeat: operation.startBeat,
        retainLeftPieceEndBeat: operation.startBeat,
    });
    if (midiSplit) {
        context.splits.push(midiSplit);
    }
    return { changed: true };
}

function planClipEndingInDelete(clip: Clip, context: DeletedTrackClipContext): DeletedClipStep | null {
    const operation = context.operation;
    const source = prepareAudioClipCutFields(clip, clip.startBeat, 0);
    if (!source) {
        return null;
    }
    const left = {
        ...clip,
        endBeat: operation.startBeat,
        ...cutEdgeFadeEntry({ start: false, end: true }),
        ...loopingMidiLengthEntry(clip),
        ...source,
    };
    context.clips.push(stripCutEdgeMicroFades(left, { start: false, end: true }));
    if (continuesLoopingMidiPhase(clip) || clip.type === 'midi') {
        const identity = globalTimeOperationClipIdentity.getClipIdentity(
            context.identityIndex,
            'delete-discard',
            context.ownerId,
            clip.id
        );
        const midiSplit = planMidiDeleteSplit({
            trackId: context.ownerId,
            clip,
            newClipId: identity.targetClipId,
            splitTimelineBeat: operation.startBeat,
            discardBeforeTimelineBeat: operation.startBeat,
            retainLeftPieceEndBeat: operation.startBeat,
        });
        if (midiSplit) {
            context.splits.push(midiSplit);
        }
        context.removeClipIds.push(identity.targetClipId);
    }
    return { changed: true };
}

function planClipStartingInDelete(clip: Clip, context: DeletedTrackClipContext): DeletedClipStep | null {
    const operation = context.operation;
    const duration = context.duration;
    const identity = globalTimeOperationClipIdentity.getClipIdentity(
        context.identityIndex,
        'delete-right',
        context.ownerId,
        clip.id
    );
    const source = prepareAudioClipCutFields(clip, operation.endBeat, -duration);
    if (!source) {
        return null;
    }
    // Same per-basis law as the spanning fragment above (#4988).
    const right = {
        ...clip,
        id: identity.targetClipId,
        startBeat: operation.startBeat,
        endBeat: clip.endBeat - duration,
        audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (operation.endBeat - clip.startBeat),
        ...deletedRightContentEntry(clip, operation),
        ...source,
    };
    context.clips.push(stripCutEdgeMicroFades(right, { start: true, end: false }));
    const midiSplit = planMidiDeleteSplit({
        trackId: context.ownerId,
        clip,
        newClipId: identity.targetClipId,
        splitTimelineBeat: operation.endBeat,
        discardBeforeTimelineBeat: operation.endBeat,
    });
    if (midiSplit) {
        context.splits.push(midiSplit);
        context.removeClipIds.push(clip.id);
    }
    return { changed: true };
}

function planDeletedClip(clip: Clip, context: DeletedTrackClipContext): DeletedClipStep | null {
    const operation = context.operation;
    if (clip.endBeat <= operation.startBeat) {
        context.clips.push(clip);
        return { changed: false };
    }
    if (clip.startBeat >= operation.endBeat) {
        return planClipAfterDelete(clip, context);
    }
    if (clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
        context.removeClipIds.push(clip.id);
        return { changed: true };
    }
    if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
        return planSpanningDeletedClip(clip, context);
    }
    if (clip.startBeat < operation.startBeat) {
        return planClipEndingInDelete(clip, context);
    }
    return planClipStartingInDelete(clip, context);
}

function prepareDeletedTracks(input: {
    state: TrackState;
    owners: readonly NormalizedOwner[];
    operation: DeleteGlobalTimeOperation;
    identities: readonly ClipReplayIdentity[];
}): {
    state: TrackState;
    splits: MidiSplitOperation[];
    removeClipIds: string[];
} | null {
    const state = input.state;
    const owners = input.owners;
    const operation = input.operation;
    const duration = operation.endBeat - operation.startBeat;
    const identityIndex = globalTimeOperationClipIdentity.indexClipIdentities(input.identities);
    const splits: MidiSplitOperation[] = [];
    const removeClipIds: string[] = [];
    let changed = false;
    const tracks: Track[] = [];

    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            tracks.push(owner.source);
            continue;
        }
        let trackChanged = false;
        const context: DeletedTrackClipContext = {
            ownerId: owner.id,
            operation,
            duration,
            identityIndex,
            splits,
            removeClipIds,
            clips: [],
        };
        for (const normalizedClip of owner.clips) {
            const step = planDeletedClip(normalizedClip.source, context);
            if (!step) {
                return null;
            }
            if (step.changed) {
                trackChanged = true;
            }
        }
        if (!trackChanged) {
            tracks.push(owner.source);
            continue;
        }
        changed = true;
        tracks.push({ ...owner.source, clips: context.clips });
    }

    if (!changed) {
        return { state, splits, removeClipIds };
    }
    return {
        state: { ...state, tracks },
        splits,
        removeClipIds,
    };
}

function prepareDuplicatedTracks(
    state: TrackState,
    owners: readonly NormalizedOwner[],
    operation: DuplicateGlobalTimeOperation,
    identities: readonly ClipReplayIdentity[]
): {
    state: TrackState;
    copies: Array<{ sourceClipId: string; newClipId: string }>;
} {
    const duration = operation.endBeat - operation.startBeat;
    const insertOperation: InsertGlobalTimeOperation = {
        type: 'insert',
        atBeat: operation.endBeat,
        durationBeats: duration,
    };
    const identityIndex = globalTimeOperationClipIdentity.indexClipIdentities(identities);
    const copies: Array<{ sourceClipId: string; newClipId: string }> = [];
    let changed = false;
    const tracks: Track[] = [];

    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            tracks.push(owner.source);
            continue;
        }
        let trackChanged = false;
        const clips: Clip[] = [];
        for (const normalizedClip of owner.clips) {
            const shifted = insertAudioSplitHelpers.insertClipGeometry(normalizedClip.source, insertOperation);
            if (shifted !== normalizedClip.source) {
                trackChanged = true;
            }
            clips.push(shifted);
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (clip.startBeat < operation.startBeat || clip.endBeat > operation.endBeat) {
                continue;
            }
            trackChanged = true;
            const identity = globalTimeOperationClipIdentity.getClipIdentity(
                identityIndex,
                'duplicate-copy',
                owner.id,
                clip.id
            );
            clips.push({
                ...clip,
                id: identity.targetClipId,
                startBeat: clip.startBeat + duration,
                endBeat: clip.endBeat + duration,
                // The copy carries the source's loop anchor shifted to its own
                // placement: a copy is the same looped clip elsewhere, so its
                // window and pass count must read identically (#4988).
                // Unanchored clips keep the key absent — the inverse plan's
                // snapshot is compared structurally against the normalized
                // live state.
                ...shiftLoopOriginEntry(clip, duration),
            });
            if (clip.type === 'midi') {
                copies.push({ sourceClipId: clip.id, newClipId: identity.targetClipId });
            }
        }
        if (!trackChanged) {
            tracks.push(owner.source);
            continue;
        }
        changed = true;
        tracks.push({ ...owner.source, clips });
    }

    if (!changed) {
        return { state, copies };
    }
    return {
        state: { ...state, tracks },
        copies,
    };
}

function prepareInsertedLocalState(input: PrepareGlobalTimeOperationStateInput): PlannedLocalState | null {
    const operation = input.operation;
    if (operation.type !== 'insert') {
        return null;
    }
    const inserted = timeOperationAlternativeOwners.runAlternativeBucketGeometry({
        state: input.trackState,
        owners: input.owners,
        run: (bucketOwners) =>
            insertAudioSplitHelpers.prepareInsertedTracks({
                state: input.trackState,
                owners: bucketOwners,
                operation,
                identities: input.clipIdentities,
            }),
    });
    if (!inserted) {
        return null;
    }
    return {
        trackState: inserted.state,
        markerState: prepareGlobalTimeOperationMarkers.prepareInsertedMarkerState(input.markerState, operation),
        clipIdentities: input.clipIdentities,
        splitAudioClips: inserted.splitAudioClips,
        midiOperation: operation,
    };
}

function prepareDuplicatedLocalState(input: PrepareGlobalTimeOperationStateInput): PlannedLocalState | null {
    const operation = input.operation;
    if (operation.type !== 'duplicate') {
        return null;
    }
    const duplicated = timeOperationAlternativeOwners.runAlternativeBucketGeometry({
        state: input.trackState,
        owners: input.owners,
        run: (bucketOwners) => prepareDuplicatedTracks(input.trackState, bucketOwners, operation, input.clipIdentities),
    });
    if (!duplicated) {
        return null;
    }
    const insertOperation: InsertGlobalTimeOperation = {
        type: 'insert',
        atBeat: operation.endBeat,
        durationBeats: operation.endBeat - operation.startBeat,
    };
    return {
        trackState: duplicated.state,
        markerState: prepareGlobalTimeOperationMarkers.prepareInsertedMarkerState(input.markerState, insertOperation),
        clipIdentities: input.clipIdentities,
        splitAudioClips: [],
        midiOperation: {
            ...operation,
            copies: duplicated.copies,
        },
    };
}

function prepareDeletedLocalState(input: PrepareGlobalTimeOperationStateInput): PlannedLocalState | null {
    const operation = input.operation;
    if (operation.type !== 'delete') {
        return null;
    }
    const deleted = timeOperationAlternativeOwners.runAlternativeBucketGeometry({
        state: input.trackState,
        owners: input.owners,
        run: (bucketOwners) =>
            prepareDeletedTracks({
                state: input.trackState,
                owners: bucketOwners,
                operation,
                identities: input.clipIdentities,
            }),
    });
    if (!deleted) {
        return null;
    }
    return {
        trackState: deleted.state,
        markerState: prepareGlobalTimeOperationMarkers.prepareDeletedMarkerState(input.markerState, operation),
        clipIdentities: input.clipIdentities,
        splitAudioClips: [],
        midiOperation: {
            ...operation,
            splits: deleted.splits,
            removeClipIds: deleted.removeClipIds,
        },
    };
}

function prepareLocalState(input: PrepareGlobalTimeOperationStateInput): PlannedLocalState | null {
    if (input.operation.type === 'insert') {
        return prepareInsertedLocalState(input);
    }
    if (input.operation.type === 'duplicate') {
        return prepareDuplicatedLocalState(input);
    }
    return prepareDeletedLocalState(input);
}

function createAutomationOwners(owners: readonly NormalizedOwner[]) {
    return owners.map((owner) => ({
        trackId: owner.id,
        eligible: owner.acceptsClipUpdate,
        clipIds: owner.clips.map((clip) => clip.id),
    }));
}

function createMidiOwners(owners: readonly NormalizedOwner[]) {
    return owners.map((owner) => ({
        trackId: owner.id,
        eligible: owner.acceptsClipUpdate,
        clips: owner.clips.map((clip) => {
            const source = clip.source;
            if (source.midiOffsetBeats === undefined) {
                return {
                    clipId: clip.id,
                    startBeat: source.startBeat,
                    endBeat: source.endBeat,
                };
            }
            return {
                clipId: clip.id,
                startBeat: source.startBeat,
                endBeat: source.endBeat,
                midiOffsetBeats: source.midiOffsetBeats,
            };
        }),
    }));
}

export const prepareGlobalTimeOperationState = {
    prepareLocalState,
    createAutomationOwners,
    createMidiOwners,
};
