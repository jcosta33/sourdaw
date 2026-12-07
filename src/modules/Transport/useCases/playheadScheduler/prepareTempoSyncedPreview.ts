import {
    type playAudioBufferPreview,
    readNativeEngineStatus,
    readNativeEnginePlayheadSeconds,
} from '#/modules/AudioEngine/useCases';
import { boundStretchRatio } from '#/utils/stretchRatioBound';
import { valuesEqual } from '#/utils/structuralEquality';

import {
    beatAtSecondsFromAnchor,
    getGoverningTempoChange,
    getTempoAtBeat,
    secondsBetweenBeats,
    splitRangeAtTempoChanges,
    type TempoChange,
} from '../../models/TempoMap';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { readNextPhysicalBarBoundary } from '../../stores/readNextPhysicalBarBoundary';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { transportStore } from '../../stores/transportStore';

import { planLoopPreview } from './planLoopPreview';
import { SCHEDULE_AHEAD_SECONDS } from './projectLoopSeamWindow';
import { schedulerSession } from './schedulerSession';

type PreviewSchedule = NonNullable<Parameters<typeof playAudioBufferPreview>[0]['schedule']>;
type PreviewSegment = NonNullable<ReturnType<PreviewSchedule>>['segments'][number];
type UnavailableReason = 'stopped' | 'looping' | 'native-output' | 'clock' | 'timing-changed' | 'ramp' | 'source-tempo';
type Timing = {
    changes: readonly TempoChange[] | null;
    tempo: number;
    numerator: number;
    denominator: number;
    meterChanges: NonNullable<typeof timeSignatureMapStore.value>['changes'] | null;
};

function readTiming(): Timing | null {
    const transport = transportStore.value;
    if (!transport) {
        return null;
    }
    return {
        changes: tempoMapStore.value?.changes ?? null,
        tempo: transport.tempo,
        numerator: transport.timeSignatureNumerator,
        denominator: transport.timeSignatureDenominator,
        meterChanges: timeSignatureMapStore.value?.changes ?? null,
    };
}

function hasCommittedBrowserClock(tempo: number): boolean {
    const anchor = schedulerSession.browserPreviewClock;
    return (
        playheadClockRef.hold === null &&
        playheadClockRef.generation === schedulerSession.generation &&
        anchor !== null &&
        anchor.relocationEpoch === schedulerSession.previewRelocationEpoch &&
        valuesEqual(
            anchor.loop,
            transportStore.value?.isLooping
                ? { start: transportStore.value.loopStart, end: transportStore.value.loopEnd }
                : null
        ) &&
        anchor.tempo === tempo &&
        valuesEqual(anchor.tempoChanges, tempoMapStore.value?.changes ?? null)
    );
}

function readClockRefusal(): UnavailableReason | null {
    const transport = transportStore.value;
    if (!transport?.isPlaying) {
        return 'stopped';
    }
    if (readNativeEngineStatus().audibleCarrier || readNativeEnginePlayheadSeconds() !== null) {
        return 'native-output';
    }
    if (!hasCommittedBrowserClock(transport.tempo)) {
        return 'clock';
    }
    return null;
}

function planSegments(
    timing: Timing,
    sourceBpm: number,
    {
        bufferDuration,
        sampleRate,
        currentTime,
    }: Pick<Parameters<PreviewSchedule>[0], 'bufferDuration' | 'sampleRate' | 'currentTime'>
): readonly [PreviewSegment, ...PreviewSegment[]] | UnavailableReason {
    const changes = timing.changes ?? [];
    const anchorBeat = playheadClockRef.beat;
    const anchorTime = playheadClockRef.audioTimeSeconds;
    const earliestTime = currentTime + SCHEDULE_AHEAD_SECONDS;
    const earliestBeat = beatAtSecondsFromAnchor(changes, anchorBeat, earliestTime - anchorTime, timing.tempo);
    const startBeat = readNextPhysicalBarBoundary({ beat: Math.max(0, earliestBeat), includeCurrent: true });
    if (startBeat === null) {
        return 'clock';
    }

    const sourceBeats = beatAtSecondsFromAnchor([], 0, bufferDuration, sourceBpm);
    function toFrame(beat: number): number {
        return Math.round((anchorTime + secondsBetweenBeats(changes, anchorBeat, beat, timing.tempo)) * sampleRate);
    }
    const segments: PreviewSegment[] = [];
    for (const { fromBeat, toBeat } of splitRangeAtTempoChanges(changes, startBeat, startBeat + sourceBeats)) {
        const startFrame = toFrame(fromBeat);
        const endFrame = toFrame(toBeat);
        if (startFrame === endFrame) {
            continue;
        }
        if (getGoverningTempoChange(changes, fromBeat + (toBeat - fromBeat) / 2)?.interpolated) {
            return 'ramp';
        }
        const playbackRate = getTempoAtBeat(changes, fromBeat, timing.tempo) / sourceBpm;
        if (!Number.isFinite(playbackRate) || playbackRate !== boundStretchRatio(playbackRate)) {
            return 'source-tempo';
        }
        segments.push({
            startTime: startFrame / sampleRate,
            endTime: endFrame / sampleRate,
            sourceOffset: secondsBetweenBeats([], 0, fromBeat - startBeat, sourceBpm),
            playbackRate,
        });
    }
    const [first, ...rest] = segments;
    return first ? [first, ...rest] : 'clock';
}

/** Capture continuity on click and choose the launch bar only once the audio is ready. */
export function prepareTempoSyncedPreview(
    sourceBpm: number,
    onUnavailable: (reason: UnavailableReason) => void
): PreviewSchedule | null {
    if (!Number.isFinite(sourceBpm) || sourceBpm <= 0) {
        onUnavailable('source-tempo');
        return null;
    }
    const refusal = readClockRefusal();
    const timing = readTiming();
    if (refusal || timing === null) {
        onUnavailable(refusal ?? 'clock');
        return null;
    }

    const transport = transportStore.value;
    if (!transport) {
        onUnavailable('clock');
        return null;
    }
    const generation = schedulerSession.generation;
    const epoch = schedulerSession.previewRelocationEpoch;
    const loop = transport.isLooping ? { start: transport.loopStart, end: transport.loopEnd } : null;
    const clickTiming = timing;
    function matchesClick(): boolean {
        const transport = transportStore.value;
        return (
            generation === schedulerSession.generation &&
            epoch === schedulerSession.previewRelocationEpoch &&
            valuesEqual(loop, transport?.isLooping ? { start: transport.loopStart, end: transport.loopEnd } : null) &&
            transport?.tempo === clickTiming.tempo &&
            transport.timeSignatureNumerator === clickTiming.numerator &&
            transport.timeSignatureDenominator === clickTiming.denominator &&
            valuesEqual(tempoMapStore.value?.changes ?? null, clickTiming.changes) &&
            valuesEqual(timeSignatureMapStore.value?.changes ?? null, clickTiming.meterChanges)
        );
    }

    return (preview) => {
        const { stop } = preview;
        const unavailable = matchesClick() ? readClockRefusal() : 'timing-changed';
        if (unavailable) {
            onUnavailable(unavailable);
            return null;
        }
        const segments =
            loop !== null
                ? planLoopPreview({
                      changes: timing.changes ?? [],
                      meterChanges: timing.meterChanges ?? [],
                      tempo: timing.tempo,
                      numerator: timing.numerator,
                      denominator: timing.denominator,
                      loopStart: loop.start,
                      loopEnd: loop.end,
                      sourceBpm,
                      bufferDuration: preview.bufferDuration,
                      sampleRate: preview.sampleRate,
                      currentTime: preview.currentTime,
                      lead: SCHEDULE_AHEAD_SECONDS,
                  })
                : planSegments(timing, sourceBpm, preview);
        if (typeof segments === 'string') {
            onUnavailable(segments);
            return null;
        }

        function invalidate(): void {
            const reason = matchesClick() ? readClockRefusal() : 'timing-changed';
            if (reason) {
                stop();
                onUnavailable(reason);
            }
        }
        schedulerSession.observeTempoPreviewClock = invalidate;
        const subscriptions = [
            transportStore.subscribe(invalidate),
            tempoMapStore.subscribe(invalidate),
            timeSignatureMapStore.subscribe(invalidate),
        ];
        return {
            segments,
            dispose: () => {
                if (schedulerSession.observeTempoPreviewClock === invalidate) {
                    schedulerSession.observeTempoPreviewClock = null;
                }
                for (const unsubscribe of subscriptions) {
                    unsubscribe();
                }
            },
        };
    };
}
