import { type Track } from '#/modules/Arrangement/stores';
import { type TempoMapStoreState } from '#/modules/Transport/stores';

import { type OfflinePpqEndpointProjector } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';

import { type OfflineScheduleTally } from './types';

/**
 * Play a frozen track's baked buffer into its strip, lifted out of
 * `scheduleTrackClips`.
 *
 * Frozen buffers render from the track's earliest clip startBeat
 * (scheduleFrozenTrack), not from timeline 0 — the source is anchored the
 * same way: region exports start (regionStart - trackStart) into the buffer;
 * regions starting before the track content start the buffer later at offset 0.
 *
 * The bake is not cut at an export's region end. A freeze keeps its printed
 * latency at the bake's head and bakes the decay of its content past that
 * content, so cutting at the region end would clip a tail that belongs to the
 * material, or shift the cut by the latency. A correct cut needs the printed
 * shift recorded when the track was frozen.
 */
export function scheduleOfflineFrozenBuffer(input: {
    offlineCtx: OfflineAudioContext;
    track: Track;
    frozenBuffer: AudioBuffer;
    /**
     * Where the buffer enters. The device chain is in the samples, so the
     * strip's input stays bypassed — the buffer enters at the pre-fader tap, as
     * live replay does (#4591): the tap sits upstream of every pre-fader send,
     * so the buses keep their feed, and of the fader, so the direct path is
     * unchanged.
     */
    destinationNode: AudioNode;
    regionStartSec: number;
    defaultTempo: number;
    changes: TempoMapStoreState['changes'];
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    warmupDelaySeconds?: number;
    tally?: OfflineScheduleTally;
    tallyStartSeconds: number;
}): void {
    const {
        offlineCtx,
        track,
        frozenBuffer,
        destinationNode,
        regionStartSec,
        defaultTempo,
        changes,
        projectPpqEndpoints,
        warmupDelaySeconds = 0,
        tally,
        tallyStartSeconds,
    } = input;
    const trackStartBeat = track.clips.length > 0 ? Math.min(...track.clips.map((clip) => clip.startBeat)) : 0;
    const trackStartSec = projectPpqEndpoints({
        startPpq: trackStartBeat,
        endPpq: trackStartBeat,
        defaultTempo,
        sampleRate: offlineCtx.sampleRate,
        changes,
    }).startSeconds;
    const when = Math.max(0, trackStartSec - regionStartSec) + warmupDelaySeconds;
    const bufferOffset = Math.max(0, regionStartSec - trackStartSec);
    const remaining = frozenBuffer.duration - bufferOffset;
    if (remaining <= 0) {
        return;
    }
    const source = offlineCtx.createBufferSource();
    source.buffer = frozenBuffer;
    source.connect(destinationNode);
    source.start(when, bufferOffset, remaining);
    if (when + remaining > tallyStartSeconds) {
        tally?.scheduledBuffers.push(frozenBuffer);
    }
}
