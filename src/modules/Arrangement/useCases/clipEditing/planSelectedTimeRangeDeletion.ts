import { loopingMidiLengthEntry } from '#/utils/clipLoopOrigin';

import { type Clip, type Track } from '../../models/Track';
import { type TrackState } from '../../repositories/track/getTrackState';
import { captureTrackTakeReKeyTransitions } from '../comping/captureTrackTakeReKeyTransitions';
import { type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';
import { planMidiDeleteSplit } from '../timeOperations/planMidiDeleteSplit';
import { type MidiSplitOperation } from '../timeOperations/timeOperationDependencies';

import { cutEdgeFadeEntry } from './cutEdgeFadeEntry';
import { prepareAudioClipCutFields } from './prepareAudioClipCutFields';
import {
    type ClipReplayIdentity,
    type NormalizedOwner,
    type NormalizedStore,
    type SelectedTimeRangeOperation,
    selectedTimeRangeDeletionInput,
} from './selectedTimeRangeDeletionInput';
import { selectedTimeRangeDeletionReplayPlan } from './selectedTimeRangeDeletionReplayPlan';
import { stripCutEdgeMicroFades } from './stripCutEdgeMicroFades';

/** A clip the deletion splits into a surviving left half (which keeps its id)
 *  and a surviving right fragment under a fresh id — the delete-spanning split.
 *  The record carries the three axes `prepareClipSplitSatellites` splits along. */
export type SpanningClipRecord = {
    sourceClipId: string;
    fragmentClipId: string;
    clipRelativeSplitBeats: number;
    contentSplitBeats: number;
    absoluteSplitBeats: number;
};

export type PlannedLocalState = {
    trackState: TrackState;
    midiOperation: {
        type: 'delete';
        startBeat: number;
        endBeat: number;
        splits: readonly MidiSplitOperation[];
        removeClipIds: readonly string[];
    };
    spanningClips: readonly SpanningClipRecord[];
};

export type PrepareSelectedTimeRangeLocalStateInput = {
    state: TrackState;
    normalized: NormalizedStore;
    requestedOwners: readonly NormalizedOwner[];
    operation: SelectedTimeRangeOperation;
    identities: readonly ClipReplayIdentity[];
};

type TrackPlanContext = {
    owner: NormalizedOwner;
    operation: SelectedTimeRangeOperation;
    identities: readonly ClipReplayIdentity[];
    splits: MidiSplitOperation[];
    removeClipIds: string[];
    spanningClips: SpanningClipRecord[];
};

type PlannedTrackClip = {
    clips: Clip[];
    identityDelta: number;
    changed: boolean;
};

function planRemovedTrackClip(clip: Clip, context: TrackPlanContext): PlannedTrackClip {
    context.removeClipIds.push(clip.id);
    return { clips: [], identityDelta: 0, changed: true };
}

function planSpanningTrackClip(clip: Clip, context: TrackPlanContext, identityIndex: number): PlannedTrackClip | null {
    const operation = context.operation;
    const leftSource = prepareAudioClipCutFields(clip, clip.startBeat, 0);
    const rightSource = prepareAudioClipCutFields(clip, operation.endBeat, 0);
    if (!leftSource || !rightSource) {
        return null;
    }
    const identity = selectedTimeRangeDeletionReplayPlan.getClipIdentity(
        context.identities,
        identityIndex,
        context.owner,
        clip
    );
    if (!identity) {
        return null;
    }
    const leftClip: Clip = stripCutEdgeMicroFades(
        {
            ...clip,
            endBeat: operation.startBeat,
            name: `${clip.name} (L)`,
            ...cutEdgeFadeEntry({ start: false, end: true }),
            ...loopingMidiLengthEntry(clip),
            ...leftSource,
        },
        { start: false, end: true }
    );
    // The fragment anchor follows the basis it creates (#4988). A
    // MIDI fragment takes the MIDI fragment law
    // (`midiFragmentWindowEntry`): one that does not loop re-bases
    // its notes and re-stamps its anchor, and a looping one keeps
    // the whole loop in the source's basis with the anchor carried,
    // so its passes are the source's. The audio
    // fragment keeps source-coordinate offsets, advanced by the
    // stretched media delta the cut consumed (`contentBeatsConsumed`),
    // so its anchor shifts by `timelineDelta - contentDelta` — zero at
    // stretch 1, the same law `prepareClipSplit`'s
    // `fragmentLoopOriginEntry` applies to the identical geometry: the
    // fragment's advance grows by exactly the offset's growth, the
    // region `audioOffsetBeats - (startBeat - loopOriginBeat)` stays
    // the source's own at any ratio, and the entry lands at the cut
    // phase. Carried unshifted, a stretched cut displaces the region
    // by `timelineDelta * (stretch - 1)` source beats. The inverse
    // plan's snapshot is compared structurally against the normalized
    // live state, so writing the shifted key is safe.
    const timelineDelta = operation.endBeat - clip.startBeat;
    const contentDelta = selectedTimeRangeDeletionInput.contentBeatsConsumed(clip, timelineDelta);
    const rightClip: Clip = stripCutEdgeMicroFades(
        {
            ...clip,
            id: identity.targetClipId,
            startBeat: operation.endBeat,
            name: `${clip.name} (R)`,
            ...cutEdgeFadeEntry({ start: true, end: false }),
            // The fragment plays on where the cut left off: the consumed
            // span is timeline beats times the ratio, the same conversion
            // the ordinary split and the warp cut below use.
            audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + contentDelta,
            ...selectedTimeRangeDeletionInput.selectedRangeRightContentEntry(clip, operation.endBeat),
            ...rightSource,
        },
        { start: true, end: false }
    );
    const midiSplit = planMidiDeleteSplit({
        trackId: context.owner.id,
        clip,
        newClipId: identity.targetClipId,
        splitTimelineBeat: operation.endBeat,
        discardBeforeTimelineBeat: operation.startBeat,
        retainLeftPieceEndBeat: operation.startBeat,
    });
    if (midiSplit) {
        context.splits.push(midiSplit);
    }
    context.spanningClips.push({
        sourceClipId: clip.id,
        fragmentClipId: identity.targetClipId,
        clipRelativeSplitBeats: operation.endBeat - clip.startBeat,
        // Content beats are timeline beats times the consumed stretch
        // law (reversedClipAudioOffsetBeats) — the same conversion the
        // ordinary split's warp axis performs. Without it the cut
        // lands short by the ratio and the fragment inherits markers
        // for audio the deleted span carried.
        contentSplitBeats: selectedTimeRangeDeletionInput.sourceContentBeatAt(clip, operation.endBeat),
        absoluteSplitBeats: operation.endBeat,
    });
    return { clips: [leftClip, rightClip], identityDelta: 1, changed: true };
}

function planLeftTrimmedTrackClip(clip: Clip, context: TrackPlanContext): PlannedTrackClip | null {
    const source = prepareAudioClipCutFields(clip, clip.startBeat, 0);
    if (!source) {
        return null;
    }
    const left = {
        ...clip,
        endBeat: context.operation.startBeat,
        ...cutEdgeFadeEntry({ start: false, end: true }),
        ...loopingMidiLengthEntry(clip),
        ...source,
    };
    return {
        clips: [stripCutEdgeMicroFades(left, { start: false, end: true })],
        identityDelta: 0,
        changed: true,
    };
}

function planHeadTrimmedTrackClip(clip: Clip, context: TrackPlanContext): PlannedTrackClip | null {
    const operation = context.operation;
    const source = prepareAudioClipCutFields(clip, operation.endBeat, 0);
    if (!source) {
        return null;
    }
    // Without ripple, removing the head is a start trim in place:
    // content after the range never moves (#4988). The MIDI side
    // advances its content offset by the trimmed span and keeps its
    // notes; a looping clip also keeps the source's loop length and
    // anchor, so its passes, seam tails and probability rolls after
    // the range are the uncut clip's. The audio side's offset advances
    // by the stretched media delta the excised span consumed
    // (`contentBeatsConsumed`), so its anchor shifts by
    // `timelineDelta - contentDelta` — zero at stretch 1, the same
    // law `prepareClipSplit`'s `fragmentLoopOriginEntry` applies to
    // the identical geometry — and the offset growth and the
    // anchor-advance growth cancel at any ratio: the region
    // `audioOffsetBeats - (startBeat - loopOriginBeat)` stays the
    // source's own and the entry lands at the cut phase. Carried
    // unshifted, a stretched trim displaces the region by
    // `timelineDelta * (stretch - 1)` source beats; shifting by the
    // raw span alone slid it under the unstretched regression
    // (#5198). Unanchored audio clips keep the key absent.
    const timelineDelta = operation.endBeat - clip.startBeat;
    const contentDelta = selectedTimeRangeDeletionInput.contentBeatsConsumed(clip, timelineDelta);
    const trimmed = {
        ...clip,
        startBeat: operation.endBeat,
        ...cutEdgeFadeEntry({ start: true, end: false }),
        // Same ratio conversion as the spanning fragment above: the
        // head inside the deleted range is content the clip no longer
        // plays.
        audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + contentDelta,
        ...selectedTimeRangeDeletionInput.selectedRangeHeadTrimContentEntry(clip, operation.endBeat),
        ...source,
    };
    return {
        clips: [stripCutEdgeMicroFades(trimmed, { start: true, end: false })],
        identityDelta: 0,
        changed: true,
    };
}

function planTrackClip(clip: Clip, context: TrackPlanContext, identityIndex: number): PlannedTrackClip | null {
    const operation = context.operation;
    if (clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
        return planRemovedTrackClip(clip, context);
    }
    if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
        return planSpanningTrackClip(clip, context, identityIndex);
    }
    if (clip.startBeat < operation.startBeat && clip.endBeat > operation.startBeat) {
        return planLeftTrimmedTrackClip(clip, context);
    }
    if (clip.startBeat < operation.endBeat && clip.endBeat > operation.endBeat) {
        return planHeadTrimmedTrackClip(clip, context);
    }
    return { clips: [clip], identityDelta: 0, changed: false };
}

function planTrack(
    context: TrackPlanContext,
    initialIdentityIndex: number
): { track: Track; identityIndex: number } | null {
    const finalClips: Clip[] = [];
    let changed = false;
    let identityIndex = initialIdentityIndex;

    for (const normalizedClip of context.owner.clips) {
        const step = planTrackClip(normalizedClip.source, context, identityIndex);
        if (!step) {
            return null;
        }
        identityIndex += step.identityDelta;
        if (step.changed) {
            changed = true;
        }
        finalClips.push(...step.clips);
    }

    if (!changed) {
        return { track: context.owner.source, identityIndex };
    }
    return {
        track: {
            ...context.owner.source,
            clips: finalClips,
        },
        identityIndex,
    };
}

function prepareLocalState(input: PrepareSelectedTimeRangeLocalStateInput): PlannedLocalState | null {
    const { state, normalized, requestedOwners, operation, identities } = input;
    const selectedIds = new Set(operation.trackIds);
    const requestedOwnersById = new Map<string, NormalizedOwner>();
    for (const owner of requestedOwners) {
        requestedOwnersById.set(owner.id, owner);
    }

    const tracks: Track[] = [];
    const splits: MidiSplitOperation[] = [];
    const removeClipIds: string[] = [];
    const spanningClips: SpanningClipRecord[] = [];
    let identityIndex = 0;
    let hasTrackChanges = false;

    for (const normalizedOwner of normalized.tracks) {
        if (!selectedIds.has(normalizedOwner.id)) {
            tracks.push(normalizedOwner.source);
            continue;
        }
        const owner = requestedOwnersById.get(normalizedOwner.id);
        if (!owner) {
            return null;
        }
        const planned = planTrack(
            { owner, operation, identities, splits, removeClipIds, spanningClips },
            identityIndex
        );
        if (!planned) {
            return null;
        }
        identityIndex = planned.identityIndex;
        tracks.push(planned.track);
        if (planned.track !== normalizedOwner.source) {
            hasTrackChanges = true;
        }
    }
    if (identityIndex !== identities.length) {
        return null;
    }

    let trackState = state;
    if (hasTrackChanges) {
        trackState = { ...state, tracks };
    }
    return {
        trackState,
        midiOperation: {
            type: 'delete',
            startBeat: operation.startBeat,
            endBeat: operation.endBeat,
            splits,
            removeClipIds,
        },
        spanningClips,
    };
}

/**
 * The take-lane half of the excise (#4841): the re-key targets are the
 * spanning records' right fragments, which stay at `endBeat` — the excise
 * leaves a gap, nothing ripples. Captured alongside the retirement, before
 * any handle publishes, so the undo closure and the inverse plan restore the
 * exact facets, and a replayed redo re-mints the same fragment take ids. The
 * projection and capture are `captureTrackTakeReKeyTransitions`.
 */
function captureSelectedRangeTakeReKeyTransitions(input: {
    owners: readonly NormalizedOwner[];
    operation: SelectedTimeRangeOperation;
    nextTrackState: TrackState;
    spanningClips: readonly SpanningClipRecord[];
    removedClipIds: readonly string[];
}): readonly TakeReKeyLaneTransition[] {
    return captureTrackTakeReKeyTransitions({
        owners: input.owners,
        afterTracks: input.nextTrackState.tracks,
        reKeyTargets: new Map(input.spanningClips.map((record) => [record.sourceClipId, record.fragmentClipId])),
        removedClipIds: new Set(input.removedClipIds),
        deleteStartBeat: input.operation.startBeat,
        deleteEndBeat: input.operation.endBeat,
    });
}

function createMidiOwners(normalized: NormalizedStore) {
    return normalized.tracks.map((owner) => {
        const clips = owner.clips.map((normalizedClip) => {
            const clip = normalizedClip.source;
            const snapshot: {
                clipId: string;
                startBeat: number;
                endBeat: number;
                midiOffsetBeats?: number;
            } = {
                clipId: clip.id,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
            };
            if (clip.midiOffsetBeats !== undefined) {
                snapshot.midiOffsetBeats = clip.midiOffsetBeats;
            }
            return snapshot;
        });
        return {
            trackId: owner.id,
            eligible: owner.acceptsClipUpdate,
            clips,
        };
    });
}

/**
 * Automation's view of the tracks this deletion touches.
 *
 * Every track is listed — a lane whose track is missing makes the preparation
 * reject — but none is `eligible`, because deleting a selected time range does
 * not ripple automation points today. The call is here for the one thing it
 * still has to do inside this transaction: retire the clip-scoped lanes of the
 * clips the deletion removes. Leaving such a lane behind pins it to a clip id
 * nothing owns, and every later time operation rejects on it.
 */
function createAutomationOwners(normalized: NormalizedStore) {
    return normalized.tracks.map((owner) => ({
        trackId: owner.id,
        eligible: false,
        clipIds: owner.clips.map((clip) => clip.id),
    }));
}

export const planSelectedTimeRangeDeletion = {
    prepareLocalState,
    captureSelectedRangeTakeReKeyTransitions,
    createMidiOwners,
    createAutomationOwners,
};
