import {
    captureAutomergeStorageTransactionScope,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { cacheAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { getMidiStoreState, removeMidiClipData, splitMidiNotesAtBeat } from '#/modules/MIDI/useCases';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type Clip, type Track } from '../../models/Track';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { trackStore, type TrackStoreState } from '../../stores/trackStore';
import { applyTakeReKeyTransitions } from '../comping/applyTakeReKeyTransitions';
import { captureTrackTakeReKeyTransitions } from '../comping/captureTrackTakeReKeyTransitions';
import { removeTakesForClips } from '../comping/removeTakesForClips';
import { resolveClipsWithComping } from '../resolveComping';
import { collectTracksClipBufferIds } from '../timeOperations/collectTracksClipBufferIds';

import { BOUNCE_SOURCE_CHANGED_MESSAGE } from './bounceAuthorityConstants';
import { captureSelectionBounceRawAuthority } from './captureSelectionBounceRawAuthority';
import { captureSelectionBounceSource } from './captureSelectionBounceSource';
import { detectSilentBake } from './detectSilentBake';
import { DRUM_PAD_TRACK_RENDER_REFUSAL_MESSAGE, isDrumPadTrack } from './isDrumPadTrack';
import { partitionSelectionBounceClips, type PartitionedSelectionClips } from './partitionSelectionBounceClips';
import { refuseRoutedMidiBake } from './refuseRoutedMidiBake';
import { renderTrackOffline, type RenderScheduleTally } from './renderOffline';
import { resolveBouncedClipMicroFadeFlags } from './resolveBouncedClipMicroFadeFlags';
import { runBounceAutomergeTransaction } from './runBounceAutomergeTransaction';
import { type MidiClipDataSnapshot, pushSelectionBounceUndo } from './selectionBounceUndo';

type CommitBounceSelectionWritesInput = {
    deferUndoEntry?: (publish: () => void) => void;
    freshTargetTrackId: string;
    targetTrack: Track;
    targetTrackIndex: number;
    freshState: TrackStoreState;
    bouncedClip: Clip;
    startBeat: number;
    endBeat: number;
    partitioned: PartitionedSelectionClips;
    beforeOwnedClips: Clip[];
    beforeOwnedClipIds: ReadonlySet<string>;
    beforeClipsOrder: string[];
    midiSnapshotsBefore: Map<string, MidiClipDataSnapshot>;
    rootIdentity: string;
    renderedBuffer: AudioBuffer;
    audioBufferId: string;
    commitValidation: (tracks: Track[]) => HandlerCommitValidation;
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
};

type RenderedSelectionBounce = {
    renderedBuffer: AudioBuffer;
    scheduleTally: RenderScheduleTally;
    hasPreEdgeSound: boolean;
    preEdgeMatchesMicroFadeOut: boolean;
};

type SelectionBounceOptions = {
    signal?: AbortSignal;
    deferUndoEntry?: (publish: () => void) => void;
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

function captureMidiSnapshots(clipIds: readonly string[]): Map<string, MidiClipDataSnapshot> {
    const snapshots = new Map<string, MidiClipDataSnapshot>();
    for (const clipId of clipIds) {
        snapshots.set(clipId, captureMidiClipData(clipId));
    }
    return snapshots;
}

function publishSelectionBounce(input: {
    targetTrack: Track;
    freshTargetTrackId: string;
    postBounceTargetTrack: Track;
    beforeOwnedClips: Clip[];
    beforeOwnedClipIds: ReadonlySet<string>;
    beforeClipsOrder: string[];
    midiSnapshotsBefore: Map<string, MidiClipDataSnapshot>;
    partitioned: PartitionedSelectionClips;
    bouncedClipId: string;
    retiredTakeLanes: readonly RetiredTakeLaneSnapshot[];
    reKeyedTakeLanes: ReturnType<typeof captureTrackTakeReKeyTransitions>;
    rawAuthority: ReturnType<typeof captureSelectionBounceRawAuthority>;
    rootIdentity: string;
    renderedBuffer: AudioBuffer;
    audioBufferId: string;
    tracksAfterBounce: Track[];
    commitValidation: (tracks: Track[]) => HandlerCommitValidation;
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
    deferUndoEntry?: (publish: () => void) => void;
}): void {
    const midiSnapshotsAfter = captureMidiSnapshots([
        ...input.partitioned.sourceMidiClipIds,
        ...input.partitioned.generatedMidiClipIds,
    ]);
    const afterOwnedClipIds = new Set([
        ...input.beforeOwnedClipIds,
        ...input.partitioned.keptRightClipIds,
        input.bouncedClipId,
    ]);
    const committedTargetTrack =
        trackStore.value?.tracks.find((candidate) => candidate.id === input.freshTargetTrackId) ??
        input.postBounceTargetTrack;
    const afterOwnedClips = structuredClone(
        committedTargetTrack.clips.filter((clip) => afterOwnedClipIds.has(clip.id))
    );
    const restoresBufferIds = collectTracksClipBufferIds([
        { ...input.targetTrack, clips: input.beforeOwnedClips },
        { ...input.targetTrack, clips: afterOwnedClips },
    ]);
    input.onCommitValidation?.(input.commitValidation(input.tracksAfterBounce));

    const publish = () => {
        cacheAudioBuffer({ buffer: input.renderedBuffer, bufferId: input.audioBufferId });
        pushSelectionBounceUndo({
            trackId: input.freshTargetTrackId,
            targetTrackKind: input.targetTrack.kind,
            rootIdentity: input.rootIdentity,
            beforeOwnedClips: input.beforeOwnedClips,
            afterOwnedClips,
            beforeClipsOrder: input.beforeClipsOrder,
            afterClipsOrder: committedTargetTrack.clips.map((clip) => clip.id),
            midiSnapshotsBefore: input.midiSnapshotsBefore,
            midiSnapshotsAfter,
            generatedMidiClipIds: input.partitioned.generatedMidiClipIds,
            removedTakeClipIds: input.partitioned.removedTakeClipIds,
            retiredTakeLanes: input.retiredTakeLanes,
            reKeyedTakeLanes: input.reKeyedTakeLanes,
            restoresBufferIds,
            rawAuthority: {
                trackObjectId: input.rawAuthority.trackObjectId,
                clipObjectIds: input.rawAuthority.clipObjectIds,
                midiObjectIds: input.rawAuthority.midiObjectIds,
            },
        });
    };
    if (input.deferUndoEntry) {
        input.deferUndoEntry(publish);
    } else {
        publish();
    }
}

function commitBounceSelectionWrites(input: CommitBounceSelectionWritesInput): void {
    if (!input.deferUndoEntry) {
        flushAutomergeStorageWrites();
    }

    const { partitioned } = input;
    const hasMidiChanges = partitioned.sourceMidiClipIds.length > 0 || partitioned.generatedMidiClipIds.length > 0;
    const rawAuthority = captureSelectionBounceRawAuthority({
        trackId: input.freshTargetTrackId,
        clips: input.beforeOwnedClips,
        midiClipIds: hasMidiChanges ? partitioned.sourceMidiClipIds : [],
    });

    const postBounceTargetTrack: Track = {
        ...input.targetTrack,
        clips: [...partitioned.keptClips, input.bouncedClip],
    };
    const tracksAfterBounce = input.freshState.tracks.slice();
    tracksAfterBounce[input.targetTrackIndex] = postBounceTargetTrack;

    const reKeyedTakeLanes = captureTrackTakeReKeyTransitions({
        owners: [{ id: input.targetTrack.id, clips: input.targetTrack.clips.map((source) => ({ source })) }],
        afterTracks: [{ id: postBounceTargetTrack.id, clips: postBounceTargetTrack.clips }],
        reKeyTargets: partitioned.reKeyTargets,
        removedClipIds: new Set(partitioned.removedTakeClipIds),
        deleteStartBeat: input.startBeat,
        deleteEndBeat: input.endBeat,
    });
    let retiredTakeLanes: readonly RetiredTakeLaneSnapshot[] = [];

    const applyStoreWrites = () => {
        trackStore.set({ ...input.freshState, tracks: tracksAfterBounce });
        for (const op of partitioned.splitOps) {
            splitMidiNotesAtBeat(op);
        }
        for (const clipId of partitioned.removedMidiClipIds) {
            removeMidiClipData([clipId]);
        }
        retiredTakeLanes = removeTakesForClips(partitioned.removedTakeClipIds);
        applyTakeReKeyTransitions(reKeyedTakeLanes);
    };

    if (input.deferUndoEntry) {
        applyStoreWrites();
    } else {
        runBounceAutomergeTransaction(applyStoreWrites);
    }

    publishSelectionBounce({
        targetTrack: input.targetTrack,
        freshTargetTrackId: input.freshTargetTrackId,
        postBounceTargetTrack,
        beforeOwnedClips: input.beforeOwnedClips,
        beforeOwnedClipIds: input.beforeOwnedClipIds,
        beforeClipsOrder: input.beforeClipsOrder,
        midiSnapshotsBefore: input.midiSnapshotsBefore,
        partitioned,
        bouncedClipId: input.bouncedClip.id,
        retiredTakeLanes,
        reKeyedTakeLanes,
        rawAuthority,
        rootIdentity: input.rootIdentity,
        renderedBuffer: input.renderedBuffer,
        audioBufferId: input.audioBufferId,
        tracksAfterBounce,
        commitValidation: input.commitValidation,
        onCommitValidation: input.onCommitValidation,
        deferUndoEntry: input.deferUndoEntry,
    });
}

async function renderSelectionBounce(
    track: Track,
    startBeat: number,
    endBeat: number,
    signal?: AbortSignal
): Promise<RenderedSelectionBounce | null> {
    let scheduleTally: RenderScheduleTally = { scheduledNotes: 0, scheduledBuffers: [], withheldDeviceTypes: [] };
    let hasPreEdgeSound = false;
    let preEdgeMatchesMicroFadeOut = false;
    // Same refusal channel as `bounceTrack`: the render throws rather than hand
    // back a buffer missing a device the session is sounding, and this bounce is
    // the most destructive of the bake paths — it removes MIDI data outright —
    // so the message has to reach the user before anything is written.
    try {
        const renderedBuffer = await renderTrackOffline(track, startBeat, endBeat, {
            abortSignal: signal,
            onScheduled: (tally) => {
                scheduleTally = tally;
            },
            onRenderedEdge: (edge) => {
                hasPreEdgeSound = edge.hasPreEdgeSound;
                preEdgeMatchesMicroFadeOut = edge.preEdgeMatchesMicroFadeOut;
            },
            targetMixer: 'keepLive',
            includeInserts: false,
            includeSends: false,
            includeAutomation: true,
            cropPrintedLatency: true,
        });
        if (!renderedBuffer) {
            return null;
        }
        return { renderedBuffer, scheduleTally, hasPreEdgeSound, preEdgeMatchesMicroFadeOut };
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : String(error), 'error');
        return null;
    }
}

function buildSelectionBouncedClip(input: {
    track: Track;
    trackId: string;
    startBeat: number;
    endBeat: number;
    audioBufferId: string;
    rendered: RenderedSelectionBounce;
}): Clip {
    const edgeCheckClips = resolveClipsWithComping(input.track.id, input.track.clips);
    return {
        id: `bounced-sel-${crypto.randomUUID()}`,
        trackId: input.trackId,
        name: `${input.track.name} (selection bounce)`,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        type: 'audio',
        audioBufferId: input.audioBufferId,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1.0,
        color: '',
        locked: false,
        muted: false,
        ...resolveBouncedClipMicroFadeFlags({
            clips: edgeCheckClips,
            startBeat: input.startBeat,
            endBeat: input.endBeat,
            renderedBuffer: input.rendered.renderedBuffer,
            hasPreEdgeSound: input.rendered.hasPreEdgeSound,
            preEdgeMatchesMicroFadeOut: input.rendered.preEdgeMatchesMicroFadeOut,
        }),
    };
}

function applySelectionBounceWrite(input: {
    trackId: string;
    startBeat: number;
    endBeat: number;
    source: NonNullable<ReturnType<typeof captureSelectionBounceSource>>;
    rendered: RenderedSelectionBounce;
    options: SelectionBounceOptions;
}): boolean {
    const freshTarget = resolveEligibleClipWriteTarget({ trackId: input.trackId });
    if (freshTarget.status !== 'eligible') {
        return false;
    }
    const freshState = trackStore.value;
    if (!freshState) {
        return false;
    }
    if (isDrumPadTrack(freshState.tracks, freshTarget.trackId)) {
        return false;
    }
    const targetTrackIndex = freshState.tracks.findIndex((candidate) => candidate.id === freshTarget.trackId);
    const targetTrack = targetTrackIndex === -1 ? undefined : freshState.tracks.at(targetTrackIndex);
    if (!targetTrack) {
        return false;
    }

    const rootIdentity = captureProjectRootIdentity();
    const beforeOwnedClips = structuredClone(
        targetTrack.clips.filter((clip) => clip.endBeat > input.startBeat && clip.startBeat < input.endBeat)
    );
    const beforeClipsOrder = targetTrack.clips.map((clip) => clip.id);
    const beforeOwnedClipIds = new Set(beforeOwnedClips.map((clip) => clip.id));
    const partitioned = partitionSelectionBounceClips(
        targetTrack.clips,
        input.startBeat,
        input.endBeat,
        input.source.timeline
    );
    if (!partitioned) {
        return false;
    }

    // Freeze the MIDI data the split/remove mutations below touch, or the
    // track-only undo would permanently destroy notes (PR #621 review —
    // pre-split the op never touched midiStore).
    const midiSnapshotsBefore = captureMidiSnapshots(partitioned.sourceMidiClipIds);
    const audioBufferId = `bounce-sel-${input.trackId}-${crypto.randomUUID()}`;
    const bouncedClip = buildSelectionBouncedClip({
        track: input.source.track,
        trackId: input.trackId,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        audioBufferId,
        rendered: input.rendered,
    });

    commitBounceSelectionWrites({
        deferUndoEntry: input.options.deferUndoEntry,
        freshTargetTrackId: freshTarget.trackId,
        targetTrack,
        targetTrackIndex,
        freshState,
        bouncedClip,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        partitioned,
        beforeOwnedClips,
        beforeOwnedClipIds,
        beforeClipsOrder,
        midiSnapshotsBefore,
        rootIdentity,
        renderedBuffer: input.rendered.renderedBuffer,
        audioBufferId,
        commitValidation: input.source.commitValidation,
        onCommitValidation: input.options.onCommitValidation,
    });
    return true;
}

function resolveInitialBounceTrack(trackId: string, startBeat: number, endBeat: number): Track | null {
    const tracks = trackStore.value?.tracks ?? [];
    const initialTrack = tracks.find((time) => time.id === trackId);
    if (!initialTrack) {
        return null;
    }
    if (isDrumPadTrack(tracks, trackId)) {
        notifyUser(DRUM_PAD_TRACK_RENDER_REFUSAL_MESSAGE, 'warning');
        return null;
    }
    if (refuseRoutedMidiBake(initialTrack, tracks)) {
        return null;
    }
    if (!initialTrack.clips.some((context) => context.endBeat > startBeat && context.startBeat < endBeat)) {
        return null;
    }
    return initialTrack;
}

export async function bounceSelection(
    trackId: string,
    startBeat: number,
    endBeat: number,
    options: SelectionBounceOptions = {}
): Promise<boolean> {
    const scope = captureAutomergeStorageTransactionScope();
    const initialTrack = resolveInitialBounceTrack(trackId, startBeat, endBeat);
    if (!initialTrack) {
        return false;
    }

    const source = captureSelectionBounceSource(initialTrack, options.signal);
    if (!source) {
        return false;
    }

    const rendered = await renderSelectionBounce(source.track, startBeat, endBeat, options.signal);
    if (!rendered) {
        return false;
    }
    if (!source.matches()) {
        notifyUser(BOUNCE_SOURCE_CHANGED_MESSAGE, 'warning');
        return false;
    }

    const silentBake = detectSilentBake({
        track: source.track,
        buffer: rendered.renderedBuffer,
        tally: rendered.scheduleTally,
        // `targetMixer: 'keepLive'` prints the target at unity, so the track's
        // own fader is not part of this render and cannot excuse a silent
        // result (matching `freezeTrack`).
        bakedFaderGain: 1,
        bakesAutomation: true,
        bakesMixerAutomation: false,
        bakesInserts: false,
        operation: 'Bounce',
    });
    if (silentBake.silentBake) {
        notifyUser(silentBake.message, 'error');
        return false;
    }

    return scope(() => applySelectionBounceWrite({ trackId, startBeat, endBeat, source, rendered, options }));
}
