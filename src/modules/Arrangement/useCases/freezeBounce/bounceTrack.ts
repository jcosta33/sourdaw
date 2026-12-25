import { captureAutomergeStorageTransactionScope } from '#/infra/store/storage/createAutomergeStorage';
import { cacheAudioBuffer } from '#/modules/AudioEngine/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { readBeatAtSamples, readSecondsAtBeat } from '#/modules/Transport/stores';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip, type Track } from '../../models/Track';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { trackStore, type TrackStoreState } from '../../stores/trackStore';
import { resolveClipsWithComping } from '../resolveComping';
import { collectTracksClipBufferIds } from '../timeOperations/collectTracksClipBufferIds';

import { BOUNCE_SOURCE_CHANGED_MESSAGE } from './bounceAuthorityConstants';
import {
    captureBounceTrackSource,
    type BounceTrackCommitValidationInput,
    type BounceTrackSource,
} from './captureBounceTrackSource';
import { commitMixerAutomation, type CommittedMixerAutomation } from './commitMixerAutomation';
import { detectSilentBake } from './detectSilentBake';
import { renderTrackOffline, type RenderOfflineOptions, type RenderScheduleTally } from './renderOffline';
import { resolveBouncedClipEndBeat } from './resolveBouncedClipEndBeat';
import { type BouncedClipMicroFadeFlags, resolveBouncedClipMicroFadeFlags } from './resolveBouncedClipMicroFadeFlags';
import { resolveBounceSpan, type BounceSpan, type BounceTailHandling } from './resolveBounceSpan';

/** Fader position of a track whose mixer moves now live in its bounced samples. */
const COMMITTED_FADER_GAIN = 1;
/** Pan position of a track whose mixer moves now live in its bounced samples. */
const COMMITTED_PAN = 0;

/**
 * Re-enters an open storage transaction. Structural twin of the type in
 * `createAutomergeStorage`, which keeps the shape unexported; passing a scope
 * into an async use case is the same contract `executeAppActionBatch` uses.
 */
export type BounceTransactionScope = <Result>(callback: () => Result) => Result;

export type AppliedBounceTrackWrite = {
    trackId: string;
    addedClipId: string;
    retiredAutomationLaneIds: string[];
};

export type PreparedBounceTrackWrite = {
    trackId: string;
    applyWrite: () => AppliedBounceTrackWrite | null;
};

export type BounceOptions = {
    includeInserts: boolean;
    includeSends: boolean;
    includeAutomation: boolean;
    normalization: 'off' | 'protection' | 'full';
    tailHandling: BounceTailHandling;
    destination: 'new-track' | 'replace';
    /**
     * Whether this bounce files its own callback undo entry. Defaults to `true`, because a
     * bounce invoked on its own is the whole of what the user did and nothing else records
     * it. A caller that already owns one atomic undo unit covering the whole command — the
     * `consolidateAllTracks` handler, which bounces every eligible track behind a single
     * `restoreTrackClipStates` inverse — passes `false`: a nested entry there would sit
     * *below* the command's own entry holding a snapshot taken part-way through the loop,
     * so undoing past the command would re-apply the bounces it just reverted.
     */
    recordUndoEntry?: boolean;
    /**
     * Re-entry into the dispatching command's storage transaction. The
     * `consolidateAllTracks` handler supplies one it captured before its first
     * `await`, because its per-track loop has already crossed that `await` by
     * the second iteration — a capture inside `bounceTrack` would then find no
     * ambient transaction and silently degrade to an unscoped write. Callers
     * that invoke `bounceTrack` synchronously inside their handler's `execute`
     * omit it and let the capture below take the ambient transaction.
     */
    transactionScope?: BounceTransactionScope;
    /**
     * Receives the filing callback for this bounce's cache + undo publication
     * instead of publishing here. The dispatched handlers pass one that runs from
     * the execution result's `afterCommit`/`afterAmbiguousCommit`, because
     * while `execute` runs the write merely pends in the dispatching
     * transaction — an entry or buffer published here would survive a commit-time
     * abort that rolls the write back, leaving an orphan buffer or phantom history
     * step whose redo resurrects the bounce outside any transaction. A caller
     * outside a command dispatch omits it and publication runs immediately.
     */
    deferUndoEntry?: (file: () => void) => void;
    /**
     * Defers the `trackStore` mutation itself to a caller that renders multiple
     * tracks before staging all writes atomically (`handleConsolidateAllTracks`).
     * Keeping live tracks untouched during Phase 1 prevents an earlier track's
     * deferred-cache bounced clip from starving downstream sidechained/routed
     * tracks during their offline render.
     */
    deferTrackWrite?: (prepared: PreparedBounceTrackWrite) => void;
    signal?: AbortSignal;
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
    withinOpenTransaction?: boolean;
};

function resolveRenderOptions(
    options: BounceOptions,
    onScheduled: (tally: RenderScheduleTally) => void,
    onRenderedEdge: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void,
    isCurrentProject: () => boolean
): RenderOfflineOptions {
    const renderOptions: RenderOfflineOptions = {
        onScheduled,
        onRenderedEdge,
        onWarning: (message) => {
            if (isCurrentProject()) {
                notifyUser(message, 'warning');
            }
        },
        includeInserts: options.includeInserts,
        includeSends: options.includeSends,
        includeAutomation: options.includeAutomation,
        normalization: options.normalization,
        autoTail: options.tailHandling === 'auto',
        cropPrintedLatency: true,
    };
    if (options.signal !== undefined) {
        renderOptions.abortSignal = options.signal;
    }
    return renderOptions;
}

function buildBouncedClip(input: {
    trackId: string;
    trackName: string;
    destination: BounceOptions['destination'];
    startBeat: number;
    endBeat: number;
    audioBufferId: string;
    microFadeFlags: BouncedClipMicroFadeFlags;
}): Clip {
    return {
        id: `bounced-clip-${crypto.randomUUID()}`,
        trackId: input.destination === 'replace' ? input.trackId : `track-bounce-${crypto.randomUUID()}`,
        name: `${input.trackName} (bounced)`,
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
        ...input.microFadeFlags,
    };
}

type WriteBounceInput = {
    freshState: TrackStoreState;
    targetTrackIndex: number;
    targetTrack: Track;
    bouncedClip: Clip;
    options: BounceOptions;
    commitsMixer: boolean;
};

type WriteBounceResult = {
    tracksAfter: Track[];
    writtenTrack: Track;
    insertedTrack?: Track;
    committedMixerAutomation: CommittedMixerAutomation | null;
};

function writeReplacedBounceTrack({
    freshState,
    targetTrack,
    bouncedClip,
    options,
    commitsMixer,
}: WriteBounceInput): WriteBounceResult {
    const replacedTrack: Track = {
        ...targetTrack,
        clips: [bouncedClip],
        devices: options.includeInserts ? [] : targetTrack.devices,
        sends: options.includeSends ? [] : targetTrack.sends,
        gain: commitsMixer ? COMMITTED_FADER_GAIN : targetTrack.gain,
        pan: commitsMixer ? COMMITTED_PAN : targetTrack.pan,
    };
    const tracks = freshState.tracks.map((candidate) => (candidate.id === targetTrack.id ? replacedTrack : candidate));
    trackStore.set({ ...freshState, tracks });
    const committedMixerAutomation = commitsMixer ? commitMixerAutomation(targetTrack.id) : null;
    return {
        tracksAfter: structuredClone(trackStore.value?.tracks ?? []),
        writtenTrack: replacedTrack,
        committedMixerAutomation,
    };
}

function writeNewBounceTrack({
    freshState,
    targetTrackIndex,
    targetTrack,
    bouncedClip,
    options,
    commitsMixer,
}: WriteBounceInput): WriteBounceResult {
    const altId = `alt-bounce-${crypto.randomUUID().slice(0, 8)}`;
    const newTrack: Track = {
        ...targetTrack,
        id: bouncedClip.trackId,
        name: `${targetTrack.name} (bounce)`,
        kind: 'audio',
        clips: [bouncedClip],
        devices: options.includeInserts ? [] : targetTrack.devices,
        sends: options.includeSends ? [] : targetTrack.sends,
        gain: commitsMixer ? COMMITTED_FADER_GAIN : targetTrack.gain,
        pan: commitsMixer ? COMMITTED_PAN : targetTrack.pan,
        frozen: false,
        freezeState: { status: 'unfrozen' },
        alternatives: [{ id: altId, name: 'Bounced', clips: [bouncedClip] }],
        activeAlternativeId: altId,
    };

    const mutedSourceTrack: Track = {
        ...targetTrack,
        clips: targetTrack.clips.map((clip) => (clip.muted ? clip : { ...clip, muted: true })),
    };

    const tracks = [...freshState.tracks];
    tracks[targetTrackIndex] = mutedSourceTrack;
    tracks.splice(targetTrackIndex + 1, 0, newTrack);
    trackStore.set({ ...freshState, tracks });
    return {
        tracksAfter: structuredClone(trackStore.value?.tracks ?? []),
        writtenTrack: newTrack,
        insertedTrack: newTrack,
        committedMixerAutomation: null,
    };
}

function writeBounceTracks(input: WriteBounceInput): WriteBounceResult {
    if (input.options.destination === 'replace') {
        return writeReplacedBounceTrack(input);
    }
    return writeNewBounceTrack(input);
}

type PublishBounceInput = {
    renderedBuffer: AudioBuffer;
    audioBufferId: string;
    recordUndoEntry: boolean;
    tracksBefore: Track[];
    tracksAfter: Track[];
    committedMixerAutomation: CommittedMixerAutomation | null;
};

function createPublishBounceEffect({
    renderedBuffer,
    audioBufferId,
    recordUndoEntry,
    tracksBefore,
    tracksAfter,
    committedMixerAutomation,
}: PublishBounceInput): () => void {
    const restoresBufferIds = [
        ...new Set([...collectTracksClipBufferIds(tracksBefore), ...collectTracksClipBufferIds(tracksAfter)]),
    ];
    return () => {
        cacheAudioBuffer({ buffer: renderedBuffer, bufferId: audioBufferId });
        if (!recordUndoEntry) {
            return;
        }
        pushUndoEntry(
            'Bounce Track',
            () => {
                const current = trackStore.value;
                if (current) {
                    trackStore.set({ ...current, tracks: tracksBefore });
                }
                committedMixerAutomation?.restore();
            },
            () => {
                const current = trackStore.value;
                if (current) {
                    trackStore.set({ ...current, tracks: tracksAfter });
                }
                committedMixerAutomation?.retire();
            },
            { restoresBufferIds }
        );
    };
}

function resolveFinalClipEndBeat(input: {
    tailHandling: BounceOptions['tailHandling'];
    startBeat: number;
    endBeat: number;
    finalEndBeat: number;
    renderedBuffer: AudioBuffer;
}): number {
    if (input.tailHandling !== 'auto') {
        return input.finalEndBeat;
    }
    return resolveBouncedClipEndBeat({
        startBeat: input.startBeat,
        musicalEndBeat: input.endBeat,
        renderedBuffer: input.renderedBuffer,
        timelineSecondsAtBeat: (beat) => readSecondsAtBeat({ beat }),
        projectSampleToBeat: readBeatAtSamples,
    });
}

function buildValidationOutcome(input: {
    bouncedClipId: string;
    written: WriteBounceResult;
}): BounceTrackCommitValidationInput {
    const retiredAutomationLaneIds = input.written.committedMixerAutomation?.retiredLanes.map((lane) => lane.id);
    return {
        replacementTracks: input.written.tracksAfter,
        addedTrackIds: input.written.insertedTrack ? [input.written.insertedTrack.id] : undefined,
        addedClipIds: [input.bouncedClipId],
        retiredAutomationLaneIds,
    };
}

type StageBounceWriteInput = {
    trackId: string;
    options: BounceOptions;
    source: BounceTrackSource;
    startBeat: number;
    bouncedEndBeat: number;
    renderedBuffer: AudioBuffer;
    microFadeFlags: BouncedClipMicroFadeFlags;
    verifySource: boolean;
};

function resolveLiveBounceTarget(trackId: string): {
    freshState: TrackStoreState;
    targetTrackIndex: number;
    targetTrack: Track;
} | null {
    const freshState = trackStore.value;
    if (!freshState) {
        return null;
    }
    const targetTrackIndex = freshState.tracks.findIndex((candidate) => candidate.id === trackId);
    const targetTrack = targetTrackIndex === -1 ? undefined : freshState.tracks[targetTrackIndex];
    if (!targetTrack || targetTrack.clips.length === 0 || !getTrackEligibility(targetTrack.kind).acceptsBounce) {
        notifyUser(BOUNCE_SOURCE_CHANGED_MESSAGE, 'warning');
        return null;
    }
    return { freshState, targetTrackIndex, targetTrack };
}

function stageBounceWrite({
    trackId,
    options,
    source,
    startBeat,
    bouncedEndBeat,
    renderedBuffer,
    microFadeFlags,
    verifySource,
}: StageBounceWriteInput): AppliedBounceTrackWrite | null {
    if (verifySource && !source.matches()) {
        notifyUser(BOUNCE_SOURCE_CHANGED_MESSAGE, 'warning');
        return null;
    }
    const resolved = resolveLiveBounceTarget(trackId);
    if (!resolved) {
        return null;
    }
    const { freshState, targetTrackIndex, targetTrack } = resolved;

    const audioBufferId = `bounce-${trackId}-${Date.now()}`;
    const bouncedClip = buildBouncedClip({
        trackId,
        trackName: targetTrack.name,
        destination: options.destination,
        startBeat,
        endBeat: bouncedEndBeat,
        audioBufferId,
        microFadeFlags,
    });
    const tracksBefore = structuredClone(freshState.tracks);
    const commitsMixer = options.includeAutomation;
    const written = writeBounceTracks({
        freshState,
        targetTrackIndex,
        targetTrack,
        bouncedClip,
        options,
        commitsMixer,
    });

    if (verifySource) {
        const validation = source.commitValidation(buildValidationOutcome({ bouncedClipId: bouncedClip.id, written }));
        if (validation) {
            options.onCommitValidation?.(validation);
        }
    }

    const publish = createPublishBounceEffect({
        renderedBuffer,
        audioBufferId,
        recordUndoEntry: options.recordUndoEntry !== false,
        tracksBefore,
        tracksAfter: written.tracksAfter,
        committedMixerAutomation: written.committedMixerAutomation,
    });
    if (options.deferUndoEntry) {
        options.deferUndoEntry(publish);
    } else {
        publish();
    }
    return {
        trackId,
        addedClipId: bouncedClip.id,
        retiredAutomationLaneIds: written.committedMixerAutomation?.retiredLanes.map((lane) => lane.id) ?? [],
    };
}

async function renderBounceAudio(
    track: Track,
    span: BounceSpan,
    options: BounceOptions,
    source: BounceTrackSource
): Promise<{
    renderedBuffer: AudioBuffer;
    scheduleTally: RenderScheduleTally;
    hasPreEdgeSound: boolean;
    preEdgeMatchesMicroFadeOut: boolean;
} | null> {
    let scheduleTally: RenderScheduleTally = { scheduledNotes: 0, scheduledBuffers: [], withheldDeviceTypes: [] };
    let hasPreEdgeSound = false;
    let preEdgeMatchesMicroFadeOut = false;
    try {
        const renderedBuffer = await renderTrackOffline(
            track,
            span.startBeat,
            span.finalEndBeat,
            resolveRenderOptions(
                options,
                (tally) => {
                    scheduleTally = tally;
                },
                (edge) => {
                    hasPreEdgeSound = edge.hasPreEdgeSound;
                    preEdgeMatchesMicroFadeOut = edge.preEdgeMatchesMicroFadeOut;
                },
                source.isCurrentProject
            )
        );
        if (!renderedBuffer) {
            return null;
        }
        return { renderedBuffer, scheduleTally, hasPreEdgeSound, preEdgeMatchesMicroFadeOut };
    } catch (error) {
        if (source.isCurrentProject()) {
            notifyUser(error instanceof Error ? error.message : String(error), 'error');
        }
        return null;
    }
}

function isEligibleBounceTarget(trackId: string): boolean {
    const initialTrack = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    return (
        initialTrack !== undefined &&
        initialTrack.clips.length > 0 &&
        getTrackEligibility(initialTrack.kind).acceptsBounce
    );
}

function resolveBounceEdgeMicroFadeFlags(
    track: Track,
    startBeat: number,
    endBeat: number,
    rendered: {
        renderedBuffer: AudioBuffer;
        hasPreEdgeSound: boolean;
        preEdgeMatchesMicroFadeOut: boolean;
    }
): BouncedClipMicroFadeFlags {
    const hasActiveCompRegions =
        takeLaneStore.value?.lanes.some((lane) => lane.trackId === track.id && lane.activeCompRegions.length > 0) ===
        true;
    const edgeCheckClips = hasActiveCompRegions ? resolveClipsWithComping(track.id, track.clips) : track.clips;
    return resolveBouncedClipMicroFadeFlags({
        clips: edgeCheckClips,
        startBeat,
        endBeat,
        renderedBuffer: rendered.renderedBuffer,
        hasPreEdgeSound: rendered.hasPreEdgeSound,
        preEdgeMatchesMicroFadeOut: rendered.preEdgeMatchesMicroFadeOut,
    });
}

export async function bounceTrack(trackId: string, options: BounceOptions): Promise<boolean> {
    if (options.signal?.aborted) {
        return false;
    }

    // Every write below `await renderTrackOffline` lands after the action's
    // storage transaction has stopped being ambient. Capture here while it is
    // still ambient; `await` outside, verify authority and write inside.
    const scope = options.transactionScope ?? captureAutomergeStorageTransactionScope();

    if (!isEligibleBounceTarget(trackId)) {
        return false;
    }

    const source = captureBounceTrackSource({
        trackId,
        includeSends: options.includeSends,
        signal: options.signal,
        transactionScope: scope,
        withinOpenTransaction: options.withinOpenTransaction === true,
    });
    if (!source) {
        return false;
    }

    const track = source.track;
    const span = resolveBounceSpan(track.clips, options.tailHandling);
    const rendered = await renderBounceAudio(track, span, options, source);
    if (!rendered) {
        return false;
    }
    if (!source.matches()) {
        notifyUser(BOUNCE_SOURCE_CHANGED_MESSAGE, 'warning');
        return false;
    }

    const silentBake = detectSilentBake({
        track,
        buffer: rendered.renderedBuffer,
        tally: rendered.scheduleTally,
        bakedFaderGain: options.includeAutomation ? track.gain : 1,
        bakesAutomation: options.includeAutomation,
        operation: 'Bounce',
    });
    if (silentBake.silentBake) {
        notifyUser(silentBake.message, 'error');
        return false;
    }

    const bouncedEndBeat = resolveFinalClipEndBeat({
        tailHandling: options.tailHandling,
        startBeat: span.startBeat,
        endBeat: span.endBeat,
        finalEndBeat: span.finalEndBeat,
        renderedBuffer: rendered.renderedBuffer,
    });
    const microFadeFlags = resolveBounceEdgeMicroFadeFlags(track, span.startBeat, bouncedEndBeat, rendered);

    if (options.deferTrackWrite) {
        options.deferTrackWrite({
            trackId,
            applyWrite: () =>
                stageBounceWrite({
                    trackId,
                    options,
                    source,
                    startBeat: span.startBeat,
                    bouncedEndBeat,
                    renderedBuffer: rendered.renderedBuffer,
                    microFadeFlags,
                    verifySource: false,
                }),
        });
        return true;
    }

    return (
        scope(() =>
            stageBounceWrite({
                trackId,
                options,
                source,
                startBeat: span.startBeat,
                bouncedEndBeat,
                renderedBuffer: rendered.renderedBuffer,
                microFadeFlags,
                verifySource: true,
            })
        ) !== null
    );
}
