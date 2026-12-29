import { type TempoMapStoreState } from '#/modules/Transport/stores';

import {
    type OfflineBeatAtSecondsFromAnchor,
    type OfflinePpqEndpointProjector,
    type OfflineTempoAtBeatResolver,
} from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { renderTempoTimeline } from './renderTempoTimeline';
import { resolveTrackCompensationDelay } from './resolveTrackCompensationDelay';

export type OfflineToasterSwingOffsetBeats = (startBeat: number, toasterPadIndex: number) => number;

type CreateOfflineTrackClockInput = {
    trackId: string;
    sampleRate: number;
    defaultTempo: number;
    changes: TempoMapStoreState['changes'];
    regionStartBeat: number;
    regionEndSeconds: number | undefined;
    warmupDelaySeconds: number | undefined;
    captured?: { readonly latency?: LatencyCompensationInput };
    latency?: LatencyCompensationInput;
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    resolveTempoAtBeat: OfflineTempoAtBeatResolver;
    beatAtSecondsFromAnchor: OfflineBeatAtSecondsFromAnchor | null | undefined;
};

export type OfflineTrackClock = {
    readonly regionStartBeat: number;
    readonly regionStartSeconds: number;
    readonly regionStartSamples: number;
    readonly compensationInput: LatencyCompensationInput | undefined;
    readonly compensationDelaySeconds: number;
    readonly regionBoundSeconds: number;
    readonly delayedRegionEndSeconds: number;
    readonly tempoTimeline: ReturnType<typeof renderTempoTimeline>;
    readonly projectBeatToSeconds: (beat: number) => number;
    readonly resolveClipTempo: (beat: number) => number;
    readonly projectSecondsToBeat: ((elapsedSeconds: number) => number) | undefined;
    readonly samplesAtBeat: (beat: number) => ReturnType<OfflinePpqEndpointProjector>;
    readonly projectNoteEndpoints: (
        startBeat: number,
        endBeat: number,
        toasterPadIndex: number,
        swingAt: OfflineToasterSwingOffsetBeats
    ) => ReturnType<OfflinePpqEndpointProjector>;
    readonly rawSecondsAtSamples: (samples: number) => number;
    readonly timelineSecondsAtSamples: (samples: number) => number;
    readonly secondsAtSamples: (samples: number) => number;
    readonly timelineSecondsAtBeat: (
        beat: number,
        toasterPadIndex: number,
        swingAt: OfflineToasterSwingOffsetBeats
    ) => number;
    readonly secondsAtBeat: (
        beat: number,
        toasterPadIndex: number,
        swingAt: OfflineToasterSwingOffsetBeats
    ) => number;
    readonly frameAtSeconds: (seconds: number) => number;
    readonly frameOnTimelineAtBeat: (beat: number) => number;
};

type OfflineTrackClockPlacementInput = {
    input: CreateOfflineTrackClockInput;
    regionStartSeconds: number;
    compensationDelaySeconds: number;
    samplesAtBeat: OfflineTrackClock['samplesAtBeat'];
    projectNoteEndpoints: OfflineTrackClock['projectNoteEndpoints'];
};

/**
 * The one timing authority for an offline track: compensation, the region
 * bounds and every beat, sample and frame conversion the track's notes,
 * controllers and bends use. It is distinct from live playback's clock and
 * carries the render's own region and order of placement.
 */
export function createOfflineTrackClock(input: CreateOfflineTrackClockInput): OfflineTrackClock {
    function projectBeatToSeconds(beat: number): number {
        return input.projectPpqEndpoints({
            startPpq: beat,
            endPpq: beat,
            defaultTempo: input.defaultTempo,
            sampleRate: input.sampleRate,
            changes: input.changes,
        }).startSeconds;
    }

    // The flat rate at a beat, not the integrated map — a clip's source-content
    // offset answers to the tempo its material was recorded at.
    function resolveClipTempo(beat: number): number {
        return input.resolveTempoAtBeat({ changes: input.changes, beat, defaultTempo: input.defaultTempo });
    }

    // The map comp resolution writes each fragment's offset against.
    const tempoTimeline = renderTempoTimeline(projectBeatToSeconds, resolveClipTempo);
    const regionStartSeconds = projectBeatToSeconds(input.regionStartBeat);
    const compensationInput = input.captured?.latency ?? input.latency;
    const compensationDelaySeconds = resolveTrackCompensationDelay(
        input.trackId,
        compensationInput,
        input.warmupDelaySeconds
    );
    const regionBoundSeconds = input.regionEndSeconds ?? Number.POSITIVE_INFINITY;
    // Where the region ends for this strip's delayed material.
    const delayedRegionEndSeconds = regionBoundSeconds + compensationDelaySeconds;

    let projectSecondsToBeat: ((elapsedSeconds: number) => number) | undefined;
    if (input.beatAtSecondsFromAnchor) {
        const beatAtSecondsFromAnchor = input.beatAtSecondsFromAnchor;
        projectSecondsToBeat = (elapsedSeconds) =>
            beatAtSecondsFromAnchor(input.changes, input.regionStartBeat, elapsedSeconds, input.defaultTempo);
    }

    function samplesAtBeat(beat: number): ReturnType<OfflinePpqEndpointProjector> {
        return input.projectPpqEndpoints({
            startPpq: beat,
            endPpq: beat,
            defaultTempo: input.defaultTempo,
            sampleRate: input.sampleRate,
            changes: input.changes,
        });
    }

    function projectNoteEndpoints(
        startBeat: number,
        endBeat: number,
        toasterPadIndex: number,
        swingAt: OfflineToasterSwingOffsetBeats
    ): ReturnType<OfflinePpqEndpointProjector> {
        const swingOffsetBeats = swingAt(startBeat, toasterPadIndex);
        return input.projectPpqEndpoints({
            startPpq: startBeat + swingOffsetBeats,
            endPpq: endBeat + swingOffsetBeats,
            defaultTempo: input.defaultTempo,
            sampleRate: input.sampleRate,
            changes: input.changes,
        });
    }

    const placement = createOfflineTrackClockPlacement({
        input,
        regionStartSeconds,
        compensationDelaySeconds,
        samplesAtBeat,
        projectNoteEndpoints,
    });

    return {
        regionStartBeat: input.regionStartBeat,
        regionStartSeconds,
        regionStartSamples: regionStartSeconds * input.sampleRate,
        compensationInput,
        compensationDelaySeconds,
        regionBoundSeconds,
        delayedRegionEndSeconds,
        tempoTimeline,
        projectBeatToSeconds,
        resolveClipTempo,
        projectSecondsToBeat,
        samplesAtBeat,
        projectNoteEndpoints,
        ...placement,
    };
}

function createOfflineTrackClockPlacement({
    input,
    regionStartSeconds,
    compensationDelaySeconds,
    samplesAtBeat,
    projectNoteEndpoints,
}: OfflineTrackClockPlacementInput) {
    function rawSecondsAtSamples(samples: number): number {
        return samples / input.sampleRate + compensationDelaySeconds;
    }

    // Where the render places a sample on the timeline, before the region start
    // clamps it: a sample before the region is negative.
    function timelineSecondsAtSamples(samples: number): number {
        return rawSecondsAtSamples(samples) - regionStartSeconds;
    }

    function secondsAtSamples(samples: number): number {
        return Math.max(0, timelineSecondsAtSamples(samples));
    }

    // Where the render places a beat on the timeline, before the region start clamps it: a beat before the
    // region is negative.
    function timelineSecondsAtBeat(
        beat: number,
        toasterPadIndex: number,
        swingAt: OfflineToasterSwingOffsetBeats
    ): number {
        const { startSamples } = projectNoteEndpoints(beat, beat, toasterPadIndex, swingAt);
        return timelineSecondsAtSamples(startSamples);
    }

    // Where the render places a beat, exactly as a note's own start is placed.
    function secondsAtBeat(beat: number, toasterPadIndex: number, swingAt: OfflineToasterSwingOffsetBeats): number {
        return Math.max(0, timelineSecondsAtBeat(beat, toasterPadIndex, swingAt));
    }

    // The frame `schedulePendingSuspends` addresses an event at a given time to.
    function frameAtSeconds(seconds: number): number {
        return Math.floor(seconds * input.sampleRate);
    }

    // The frame the timeline gives a beat, below zero before the region start: the clock the channel bend is
    // ordered on, and the one a note's own bend is compared with its moves on.
    function frameOnTimelineAtBeat(beat: number): number {
        return frameAtSeconds(timelineSecondsAtSamples(samplesAtBeat(beat).startSamples));
    }

    return {
        rawSecondsAtSamples,
        timelineSecondsAtSamples,
        secondsAtSamples,
        timelineSecondsAtBeat,
        secondsAtBeat,
        frameAtSeconds,
        frameOnTimelineAtBeat,
    };
}
