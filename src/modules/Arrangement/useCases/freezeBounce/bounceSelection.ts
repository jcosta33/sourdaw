import {
    captureAutomergeStorageTransactionScope,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { cacheAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { getMidiStoreState, removeMidiClipData, splitMidiNotesAtBeat } from '#/modules/MIDI/useCases';
import { continuesLoopingMidiPhase, loopingMidiLengthEntry, midiFragmentWindowEntry } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip, type Track } from '../../models/Track';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { trackStore, type TrackStoreState } from '../../stores/trackStore';
import { applySlicedClipFades } from '../clipEditing/applySlicedClipFades';
import { audioSourceAtBeat } from '../clipEditing/audioSourceAtBeat';
import { stripCutEdgeMicroFades } from '../clipEditing/stripCutEdgeMicroFades';
import { applyTakeReKeyTransitions } from '../comping/applyTakeReKeyTransitions';
import { captureTrackTakeReKeyTransitions } from '../comping/captureTrackTakeReKeyTransitions';
import { removeTakesForClips } from '../comping/removeTakesForClips';
import { resolveClipsWithComping } from '../resolveComping';
import { collectTracksClipBufferIds } from '../timeOperations/collectTracksClipBufferIds';

import { BOUNCE_SOURCE_CHANGED_MESSAGE } from './bounceAuthorityConstants';
import { captureSelectionBounceRawAuthority } from './captureSelectionBounceRawAuthority';
import { captureSelectionBounceSource } from './captureSelectionBounceSource';
import { detectSilentBake } from './detectSilentBake';
import { renderTrackOffline, type RenderScheduleTally } from './renderOffline';
import { resolveBouncedClipMicroFadeFlags } from './resolveBouncedClipMicroFadeFlags';
import { runBounceAutomergeTransaction } from './runBounceAutomergeTransaction';
import { type MidiClipDataSnapshot, pushSelectionBounceUndo } from './selectionBounceUndo';

type SelectionBounceSplitOp = {
    sourceClipId: string;
    newClipId: string;
    splitBeat: number;
    discardBeforeBeat?: number;
    copiesLoopMaterial: boolean;
};

type CommitBounceSelectionWritesInput = {
    deferUndoEntry?: (publish: () => void) => void;
    freshTargetTrackId: string;
    targetTrack: Track;
    targetTrackIndex: number;
    freshState: TrackStoreState;
    keptClips: Clip[];
    bouncedClip: Clip;
    startBeat: number;
    endBeat: number;
    removedTakeClipIds: string[];
    reKeyTargets: Map<string, string>;
    splitOps: SelectionBounceSplitOp[];
    removedMidiClipIds: string[];
    beforeOwnedClips: Clip[];
    beforeOwnedClipIds: ReadonlySet<string>;
    keptRightClipIds: string[];
    beforeClipsOrder: string[];
    sourceMidiClipIds: string[];
    generatedMidiClipIds: string[];
    midiSnapshotsBefore: Map<string, MidiClipDataSnapshot>;
    rootIdentity: string;
    renderedBuffer: AudioBuffer;
    audioBufferId: string;
    commitValidation: (tracks: Track[]) => HandlerCommitValidation;
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
};

function captureMidiClipData(clipId: string): MidiClipDataSnapshot {
    const state = getMidiStoreState();
    const notes = state?.notesByClipId[clipId];
    const controlChanges = state?.ccByClipId[clipId];
    const pitchBends = state?.pitchBendByClipId[clipId];
    return {
        notes: notes ? structuredClone(notes) : null,
        controlChanges: controlChanges ? structuredClone(controlChanges) : null,
        pitchBends: pitchBends ? structuredClone(pitchBends) : null,
    };
}

/** A shortened left fragment must not redefine an implicit original repeat period. */
function bouncedLeftContentEntry(clip: Clip) {
    if (clip.type === 'midi') {
        return loopingMidiLengthEntry(clip);
    }
    if (!clip.loopEnabled || clip.loopLength !== undefined) {
        return {};
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        loopEnabled: true,
    });
    return { loopLength: loopLengthBeats };
}

/** A right audio fragment keeps its physical entry and the original pass/reset grid. */
function bouncedRightContentEntry(clip: Clip, endBeat: number, timeline: TempoTimeline) {
    if (clip.type === 'midi') {
        return midiFragmentWindowEntry(clip, endBeat, endBeat);
    }
    const source = audioSourceAtBeat(clip, endBeat, timeline);
    return source ? { ...source, midiOffsetBeats: 0 } : null;
}

function commitBounceSelectionWrites(input: CommitBounceSelectionWritesInput): void {
    if (!input.deferUndoEntry) {
        flushAutomergeStorageWrites();
    }

    const hasMidiChanges = input.sourceMidiClipIds.length > 0 || input.generatedMidiClipIds.length > 0;
    const rawAuthority = captureSelectionBounceRawAuthority({
        trackId: input.freshTargetTrackId,
        clips: input.beforeOwnedClips,
        midiClipIds: hasMidiChanges ? input.sourceMidiClipIds : [],
    });

    const postBounceTargetTrack: Track = {
        ...input.targetTrack,
        clips: [...input.keptClips, input.bouncedClip],
    };
    const tracksAfterBounce = input.freshState.tracks.slice();
    tracksAfterBounce[input.targetTrackIndex] = postBounceTargetTrack;

    const reKeyedTakeLanes = captureTrackTakeReKeyTransitions({
        owners: [{ id: input.targetTrack.id, clips: input.targetTrack.clips.map((source) => ({ source })) }],
        afterTracks: [{ id: postBounceTargetTrack.id, clips: postBounceTargetTrack.clips }],
        reKeyTargets: input.reKeyTargets,
        removedClipIds: new Set(input.removedTakeClipIds),
        deleteStartBeat: input.startBeat,
        deleteEndBeat: input.endBeat,
    });
    let retiredTakeLanes: readonly RetiredTakeLaneSnapshot[] = [];

    const applyStoreWrites = () => {
        trackStore.set({
            ...input.freshState,
            tracks: tracksAfterBounce,
        });
        for (const op of input.splitOps) {
            splitMidiNotesAtBeat(op);
        }
        for (const clipId of input.removedMidiClipIds) {
            removeMidiClipData([clipId]);
        }
        retiredTakeLanes = removeTakesForClips(input.removedTakeClipIds);
        applyTakeReKeyTransitions(reKeyedTakeLanes);
    };

    if (input.deferUndoEntry) {
        applyStoreWrites();
    } else {
        runBounceAutomergeTransaction(applyStoreWrites);
    }

    const midiSnapshotsAfter = new Map<string, MidiClipDataSnapshot>();
    for (const clipId of [...input.sourceMidiClipIds, ...input.generatedMidiClipIds]) {
        midiSnapshotsAfter.set(clipId, captureMidiClipData(clipId));
    }

    const afterOwnedClipIds = new Set([...input.beforeOwnedClipIds, ...input.keptRightClipIds, input.bouncedClip.id]);
    const committedTargetTrack =
        trackStore.value?.tracks.find((candidate) => candidate.id === input.freshTargetTrackId) ??
        postBounceTargetTrack;
    const afterOwnedClips = structuredClone(
        committedTargetTrack.clips.filter((clip) => afterOwnedClipIds.has(clip.id))
    );
    const afterClipsOrder = committedTargetTrack.clips.map((clip) => clip.id);
    // Undo restores the pre-bounce owned clips, redo the post-bounce ones;
    // both carry clips referencing audio buffers the history must keep alive.
    const restoresBufferIds = collectTracksClipBufferIds([
        { ...input.targetTrack, clips: input.beforeOwnedClips },
        { ...input.targetTrack, clips: afterOwnedClips },
    ]);
    input.onCommitValidation?.(input.commitValidation(tracksAfterBounce));
    const publish = () => {
        cacheAudioBuffer({ buffer: input.renderedBuffer, bufferId: input.audioBufferId });
        pushSelectionBounceUndo({
            trackId: input.freshTargetTrackId,
            targetTrackKind: input.targetTrack.kind,
            rootIdentity: input.rootIdentity,
            beforeOwnedClips: input.beforeOwnedClips,
            afterOwnedClips,
            beforeClipsOrder: input.beforeClipsOrder,
            afterClipsOrder,
            midiSnapshotsBefore: input.midiSnapshotsBefore,
            midiSnapshotsAfter,
            generatedMidiClipIds: input.generatedMidiClipIds,
            removedTakeClipIds: input.removedTakeClipIds,
            retiredTakeLanes,
            reKeyedTakeLanes,
            restoresBufferIds,
            rawAuthority: {
                trackObjectId: rawAuthority.trackObjectId,
                clipObjectIds: rawAuthority.clipObjectIds,
                midiObjectIds: rawAuthority.midiObjectIds,
            },
        });
    };
    if (input.deferUndoEntry) {
        input.deferUndoEntry(publish);
    } else {
        publish();
    }
}

type SelectionBounceOptions = {
    signal?: AbortSignal;
    deferUndoEntry?: (publish: () => void) => void;
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
};

export async function bounceSelection(
    trackId: string,
    startBeat: number,
    endBeat: number,
    options: SelectionBounceOptions = {}
): Promise<boolean> {
    const scope = captureAutomergeStorageTransactionScope();
    // Selection bounce uses hardcoded options for now, but could be extended
    const state = trackStore.value;
    if (!state) {
        return false;
    }

    const initialTrack = state.tracks.find((time) => time.id === trackId);
    if (!initialTrack) {
        return false;
    }

    const clipsInRange = initialTrack.clips.filter(
        (context) => context.endBeat > startBeat && context.startBeat < endBeat
    );
    if (clipsInRange.length === 0) {
        return false;
    }

    const source = captureSelectionBounceSource(initialTrack, options.signal);
    if (!source) {
        return false;
    }

    const track = source.track;

    let scheduleTally: RenderScheduleTally = { scheduledNotes: 0, scheduledBuffers: [], withheldDeviceTypes: [] };
    let hasPreEdgeSound = false;
    let preEdgeMatchesMicroFadeOut = false;
    // Same refusal channel as `bounceTrack`: the render throws rather than hand
    // back a buffer missing a device the session is sounding, and this bounce is
    // the most destructive of the bake paths — it removes MIDI data outright —
    // so the message has to reach the user before anything is written.
    let renderedBuffer: AudioBuffer | null;
    try {
        renderedBuffer = await renderTrackOffline(track, startBeat, endBeat, {
            abortSignal: options.signal,
            onScheduled: (tally) => {
                scheduleTally = tally;
            },
            onRenderedEdge: (edge) => {
                hasPreEdgeSound = edge.hasPreEdgeSound;
                preEdgeMatchesMicroFadeOut = edge.preEdgeMatchesMicroFadeOut;
            },
            cropPrintedLatency: true,
        });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : String(error), 'error');
        return false;
    }

    if (!renderedBuffer) {
        return false;
    }

    if (!source.matches()) {
        notifyUser(BOUNCE_SOURCE_CHANGED_MESSAGE, 'warning');
        return false;
    }

    // The most destructive of the four bake paths: it replaces clips *and*
    // calls `removeMidiClipData`, so the notes are gone from the MIDI store
    // outright rather than merely detached from the track. The renderer keeps
    // the original track so stateful devices receive pre-region history; its
    // tally boundary still observes only sources reaching the returned range.
    const silentBake = detectSilentBake({
        track,
        buffer: renderedBuffer,
        tally: scheduleTally,
        // Defaults: `targetMixer: 'bake'` with automation included, so the
        // track's fader and its lanes are both folded into the samples.
        bakedFaderGain: track.gain,
        bakesAutomation: true,
        operation: 'Bounce',
    });
    if (silentBake.silentBake) {
        notifyUser(silentBake.message, 'error');
        return false;
    }

    return scope(() => {
        const freshTarget = resolveEligibleClipWriteTarget({ trackId });
        if (freshTarget.status !== 'eligible') {
            return false;
        }

        const freshState = trackStore.value;
        if (!freshState) {
            return false;
        }

        const targetTrackIndex = freshState.tracks.findIndex((candidate) => candidate.id === freshTarget.trackId);
        if (targetTrackIndex === -1) {
            return false;
        }

        const targetTrack = freshState.tracks.at(targetTrackIndex);
        if (!targetTrack) {
            return false;
        }

        const rootIdentity = captureProjectRootIdentity();
        const beforeOwnedClips = structuredClone(
            targetTrack.clips.filter((clip) => clip.endBeat > startBeat && clip.startBeat < endBeat)
        );
        const beforeClipsOrder = targetTrack.clips.map((clip) => clip.id);
        const beforeOwnedClipIds = new Set(beforeOwnedClips.map((clip) => clip.id));

        // Partial overlaps are split at the selection edges so out-of-range
        // material survives (ledger M-031) — same split convention as
        // deleteTimeRange (#608). Fully-inside clips are removed with their
        // MIDI data cleaned. Notes are clip-relative, so kept parts keep their
        // alignment via media-beat partitioning below.
        const keptClips: Clip[] = [];
        const keptRightClipIds: string[] = [];
        const removedMidiClipIds: string[] = [];
        const removedTakeClipIds: string[] = [];
        const reKeyTargets = new Map<string, string>();
        const sourceMidiClipIds: string[] = [];
        const generatedMidiClipIds: string[] = [];
        const splitOps: SelectionBounceSplitOp[] = [];

        for (const clip of targetTrack.clips) {
            if (clip.endBeat <= startBeat || clip.startBeat >= endBeat) {
                keptClips.push(clip);
                continue;
            }
            if (clip.type === 'midi') {
                sourceMidiClipIds.push(clip.id);
            }
            if (clip.startBeat >= startBeat && clip.endBeat <= endBeat) {
                // Fully inside the selection: replaced by the bounce.
                removedMidiClipIds.push(clip.id);
                removedTakeClipIds.push(clip.id);
                continue;
            }
            const rightSource =
                clip.endBeat > endBeat ? bouncedRightContentEntry(clip, endBeat, source.timeline) : null;
            if (clip.endBeat > endBeat && rightSource === null) {
                return false;
            }
            if (clip.startBeat < startBeat && clip.endBeat > endBeat) {
                // Spans the selection: keep both outside parts.
                const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
                keptRightClipIds.push(rightClipId);
                reKeyTargets.set(clip.id, rightClipId);
                // The fragment anchor follows the basis it creates (#4988):
                // `bouncedRightContentEntry`.
                keptClips.push(
                    stripCutEdgeMicroFades(
                        applySlicedClipFades(
                            {
                                ...clip,
                                endBeat: startBeat,
                                name: `${clip.name} (L)`,
                                ...bouncedLeftContentEntry(clip),
                            },
                            clip,
                            { startBeat: clip.startBeat, endBeat: startBeat },
                            source.timeline
                        ),
                        { start: false, end: true }
                    ),
                    stripCutEdgeMicroFades(
                        applySlicedClipFades(
                            {
                                ...clip,
                                id: rightClipId,
                                startBeat: endBeat,
                                name: `${clip.name} (R)`,
                                audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (endBeat - clip.startBeat),
                                ...rightSource,
                            },
                            clip,
                            { startBeat: endBeat, endBeat: clip.endBeat },
                            source.timeline
                        ),
                        { start: true, end: false }
                    )
                );
                if (clip.type === 'midi') {
                    generatedMidiClipIds.push(rightClipId);
                    splitOps.push({
                        sourceClipId: clip.id,
                        newClipId: rightClipId,
                        splitBeat: endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
                        discardBeforeBeat: startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
                        copiesLoopMaterial: continuesLoopingMidiPhase(clip),
                    });
                }
                continue;
            }
            if (clip.startBeat < startBeat) {
                // Crosses the left edge: keep the left part; in-selection notes
                // move to a throwaway id and are removed.
                keptClips.push(
                    stripCutEdgeMicroFades(
                        applySlicedClipFades(
                            { ...clip, endBeat: startBeat, ...bouncedLeftContentEntry(clip) },
                            clip,
                            { startBeat: clip.startBeat, endBeat: startBeat },
                            source.timeline
                        ),
                        { start: false, end: true }
                    )
                );
                if (clip.type === 'midi') {
                    const mediaSplit = startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                    const discardId = `clip-bsel-discard-${crypto.randomUUID().slice(0, 8)}`;
                    generatedMidiClipIds.push(discardId);
                    // A looping clip keeps its whole loop: the discard copy takes
                    // the rows only to be removed.
                    splitOps.push({
                        sourceClipId: clip.id,
                        newClipId: discardId,
                        splitBeat: mediaSplit,
                        discardBeforeBeat: mediaSplit,
                        copiesLoopMaterial: continuesLoopingMidiPhase(clip),
                    });
                    removedMidiClipIds.push(discardId);
                }
                continue;
            }
            // Crosses the right edge: keep the right part, re-based to endBeat on
            // a fresh id (its MIDI media starts at the split point).
            const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
            keptRightClipIds.push(rightClipId);
            reKeyTargets.set(clip.id, rightClipId);
            // Same per-basis law as the spanning fragment above (#4988).
            keptClips.push(
                stripCutEdgeMicroFades(
                    applySlicedClipFades(
                        {
                            ...clip,
                            id: rightClipId,
                            startBeat: endBeat,
                            audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (endBeat - clip.startBeat),
                            ...rightSource,
                        },
                        clip,
                        { startBeat: endBeat, endBeat: clip.endBeat },
                        source.timeline
                    ),
                    { start: true, end: false }
                )
            );
            if (clip.type === 'midi') {
                generatedMidiClipIds.push(rightClipId);
                const mediaSplit = endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                splitOps.push({
                    sourceClipId: clip.id,
                    newClipId: rightClipId,
                    splitBeat: mediaSplit,
                    discardBeforeBeat: mediaSplit,
                    copiesLoopMaterial: continuesLoopingMidiPhase(clip),
                });
                removedMidiClipIds.push(clip.id);
            }
        }

        // Freeze the MIDI data the split/remove mutations below touch, or the
        // track-only undo would permanently destroy notes (PR #621 review —
        // pre-split the op never touched midiStore). Source entries are frozen
        // before mutation; generated entries (kept right parts, throwaway
        // discards) are frozen after so redo reinstates them.
        const midiSnapshotsBefore = new Map<string, MidiClipDataSnapshot>();
        for (const clipId of sourceMidiClipIds) {
            midiSnapshotsBefore.set(clipId, captureMidiClipData(clipId));
        }

        const hasActiveCompRegions =
            takeLaneStore.value?.lanes.some(
                (lane) => lane.trackId === track.id && lane.activeCompRegions.length > 0
            ) === true;
        const edgeCheckClips = hasActiveCompRegions ? resolveClipsWithComping(track.id, track.clips) : track.clips;
        const audioBufferId = `bounce-sel-${trackId}-${crypto.randomUUID()}`;
        const bouncedClip: Clip = {
            id: `bounced-sel-${crypto.randomUUID()}`,
            trackId,
            name: `${track.name} (selection bounce)`,
            startBeat,
            endBeat,
            type: 'audio',
            audioBufferId,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1.0,
            color: '',
            locked: false,
            muted: false,
            ...resolveBouncedClipMicroFadeFlags({
                clips: edgeCheckClips,
                startBeat,
                endBeat,
                renderedBuffer,
                hasPreEdgeSound,
                preEdgeMatchesMicroFadeOut,
            }),
        };

        commitBounceSelectionWrites({
            deferUndoEntry: options.deferUndoEntry,
            freshTargetTrackId: freshTarget.trackId,
            targetTrack,
            targetTrackIndex,
            freshState,
            keptClips,
            bouncedClip,
            startBeat,
            endBeat,
            removedTakeClipIds,
            reKeyTargets,
            splitOps,
            removedMidiClipIds,
            beforeOwnedClips,
            beforeOwnedClipIds,
            keptRightClipIds,
            beforeClipsOrder,
            sourceMidiClipIds,
            generatedMidiClipIds,
            midiSnapshotsBefore,
            rootIdentity,
            renderedBuffer,
            audioBufferId,
            commitValidation: source.commitValidation,
            onCommitValidation: options.onCommitValidation,
        });
        return true;
    });
}
