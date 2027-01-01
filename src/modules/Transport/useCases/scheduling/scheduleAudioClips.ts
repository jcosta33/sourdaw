import { collaborationAssetTransfer } from '#/modules/Arrangement/useCases';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type SourceWithFade } from '../../models/SourceWithFade';
import { type TransportState } from '../../models/TransportState';
import { retireSupersededMidiMedia } from '../playheadScheduler/retireSupersededMidiMedia';
import { schedulerSession } from '../playheadScheduler/schedulerSession';

import { createAudioPartEmitter, type AudioBufferLookup } from './createAudioPartEmitter';
import { disposeAudioClipScheduling } from './disposeAudioClipScheduling';
import { type PlannedAudioPartInfo, planAudioWindow } from './planAudioWindow';
import { scheduledAudioPartKeys } from './scheduledAudioPartKeys';

// Vite HMR: clear the pool before this module is replaced so a fresh
// AudioContext never inherits GainNodes wired into the disposed graph.
import.meta.hot?.dispose(() => {
    disposeAudioClipScheduling();
});

function readCachedAudioBuffer(info: PlannedAudioPartInfo): AudioBuffer | null {
    return getCachedAudioBuffer({ bufferId: info.bufferId });
}

function handleMissingWindowBuffer(info: PlannedAudioPartInfo): boolean {
    const isRecordingClip = info.bufferId.startsWith('rec-');
    if (isRecordingClip) {
        return false;
    }
    const assets = collaborationAssetTransfer.read('scheduleAudioClips');
    if (assets.isSessionActive() && info.part.assetHash) {
        // Deliberately unconditional: AssetTransfer owns both the dedup and
        // the retry policy, because only it knows whether a request is still
        // alive. A dedup Set here would record "asked once, ever" and keep the
        // clip silent after a failed transfer.
        assets.current()?.requestAsset(info.part.assetHash);
        return false;
    }
    notifyUser(`Missing audio for clip "${info.part.name}" — re-import the audio file`, 'warning');
    return true;
}

function consumeReenteredAudioTracks(
    reenteredTrackIds: ReadonlySet<string>,
    activeAudioSources: AudioBufferSourceNode[],
    scheduledAudioClipsSet: Set<string>
): void {
    const soundingTrackIds = new Set<string>();
    for (const source of activeAudioSources as SourceWithFade[]) {
        if (source.scheduledTrackId !== undefined) {
            soundingTrackIds.add(source.scheduledTrackId);
        }
    }
    const consumedTrackIds = new Set<string>();
    for (const trackId of reenteredTrackIds) {
        if (soundingTrackIds.has(trackId)) {
            consumedTrackIds.add(trackId);
        }
    }
    scheduledAudioPartKeys.consumeReenteredTrackIds(scheduledAudioClipsSet, consumedTrackIds);
}

export function scheduleAudioClips(
    fromBeat: number,
    toBeat: number,
    accumulatedPosition: number,
    scheduledAudioClipsSet: Set<string>,
    scheduledFrozenTracks: Set<string>,
    activeAudioSources: AudioBufferSourceNode[],
    transport: TransportState,
    initialSchedulingAnchor?: number,
    options: { mediaOwnerTransition?: boolean; onlyTrackId?: string; rollingSchedulingAnchor?: number } = {}
): void {
    // #4784 — the window floor names a boundary the playhead stands at or
    // behind: a wrap handover or a landing. A steady-state window opens one
    // look-ahead past the playhead, where the unfloored mid-buffer
    // continuation is the correct join.
    const playheadInWrapHandover =
        transport.isLooping === true &&
        accumulatedPosition < transport.loopStart &&
        (schedulerSession.pendingSeam !== null || schedulerSession.lastLoopSeamAudioTime !== null);
    const floorsToWindowStart =
        fromBeat <= accumulatedPosition ||
        (transport.isLooping === true && fromBeat === transport.loopStart) ||
        playheadInWrapHandover;

    const windowPlan = planAudioWindow({
        fromBeat,
        toBeat,
        accumulatedPosition,
        scheduledAudioClipsSet,
        scheduledFrozenTracks,
        activeAudioSources,
        transport,
        initialSchedulingAnchor,
        options,
        floorsToWindowStart,
    });
    if (!windowPlan) {
        return;
    }

    const buffers: AudioBufferLookup = {
        getWindowBuffer: readCachedAudioBuffer,
        handleMissingWindowBuffer,
        getContinuationBuffer: readCachedAudioBuffer,
    };
    const emitter = createAudioPartEmitter({
        ctx: windowPlan.ctx,
        changes: windowPlan.changes,
        transport,
        activeAudioSources,
        scheduler: windowPlan,
        buffers,
    });
    for (const trackPlan of windowPlan.audioTracks) {
        emitter.emitTrack(trackPlan);
    }

    retireSupersededMidiMedia(
        windowPlan.unfrozenTracks,
        windowPlan.ctx,
        scheduledAudioClipsSet,
        scheduledFrozenTracks,
        activeAudioSources
    );

    consumeReenteredAudioTracks(windowPlan.reenteredTrackIds, activeAudioSources, scheduledAudioClipsSet);
}
