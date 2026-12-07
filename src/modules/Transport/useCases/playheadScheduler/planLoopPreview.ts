import {
    beatAtSecondsFromAnchor,
    getConstantTempoInRange,
    secondsBetweenBeats,
    type TempoChange,
} from '../../models/TempoMap';
import { getBarAtBeat, getTimeSignatureSegmentAtBeat, type TimeSignatureChange } from '../../models/TimeSignatureMap';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { readNextPhysicalBarBoundary } from '../../stores/readNextPhysicalBarBoundary';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

type LoopPlan = {
    changes: readonly TempoChange[];
    meterChanges: readonly TimeSignatureChange[];
    tempo: number;
    numerator: number;
    denominator: number;
    loopStart: number;
    loopEnd: number;
    sourceBpm: number;
    bufferDuration: number;
    sampleRate: number;
    currentTime: number;
    lead: number;
};

/** Plan one continuous source against the scheduler's committed cycle. */
export function planLoopPreview(input: LoopPlan) {
    const {
        changes,
        meterChanges,
        tempo,
        numerator,
        denominator,
        loopStart,
        loopEnd,
        sourceBpm,
        bufferDuration,
        sampleRate,
        currentTime,
        lead,
    } = input;
    const anchorBeat = playheadClockRef.beat;
    const anchorTime = playheadClockRef.audioTimeSeconds;
    if (
        !Number.isFinite(loopStart) ||
        !Number.isFinite(loopEnd) ||
        loopStart < 0 ||
        loopEnd <= loopStart ||
        anchorBeat >= loopEnd ||
        !Number.isFinite(anchorBeat) ||
        !Number.isFinite(anchorTime) ||
        !Number.isFinite(currentTime) ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0 ||
        !Number.isFinite(bufferDuration) ||
        bufferDuration <= 0
    ) {
        return 'looping' as const;
    }
    const meter = getTimeSignatureSegmentAtBeat(meterChanges, loopStart, numerator, denominator);
    const startsOnBar =
        meter.startBeat === loopStart || getBarAtBeat(meterChanges, loopStart, numerator, denominator).opensBar;
    const endsOnBar = getBarAtBeat(
        meterChanges.filter((change) => change.beat < loopEnd),
        loopEnd,
        numerator,
        denominator
    ).opensBar;
    if (!startsOnBar || !endsOnBar || meter.endBeat < loopEnd) {
        return 'looping' as const;
    }
    const cycleTempo = getConstantTempoInRange(changes, loopStart, loopEnd, tempo);
    if (cycleTempo === null) {
        return 'looping' as const;
    }
    const rate = cycleTempo / sourceBpm;
    if (!Number.isFinite(rate) || rate !== boundStretchRatio(rate)) {
        return 'source-tempo' as const;
    }
    const seam = playheadClockRef.pendingLoopSeam;
    const naturalSeam = anchorTime + secondsBetweenBeats(changes, anchorBeat, loopEnd, tempo);
    const seamTime =
        seam && seam.loopStart === loopStart && seam.loopEnd === loopEnd ? seam.audioTimeSeconds : naturalSeam;
    const cycleSeconds = secondsBetweenBeats(changes, loopStart, loopEnd, tempo);
    const earliest = currentTime + lead;
    let position: number;
    let positionTime: number;
    if (earliest < seamTime) {
        positionTime = earliest;
        position = beatAtSecondsFromAnchor(changes, anchorBeat, earliest - anchorTime, tempo);
    } else {
        const passes = Math.floor((earliest - seamTime) / cycleSeconds);
        positionTime = seamTime + passes * cycleSeconds;
        position = beatAtSecondsFromAnchor(changes, loopStart, earliest - positionTime, tempo);
        positionTime = earliest;
    }
    let boundary = readNextPhysicalBarBoundary({ beat: Math.max(0, position), includeCurrent: true });
    if (boundary === null) return 'clock' as const;
    let startTime = positionTime + secondsBetweenBeats(changes, position, boundary, tempo);
    if (boundary >= loopEnd) {
        startTime =
            earliest < seamTime ? seamTime : positionTime + secondsBetweenBeats(changes, position, loopEnd, tempo);
        boundary = loopStart;
    }
    let startFrame = Math.round(startTime * sampleRate);
    if (startFrame < Math.ceil(earliest * sampleRate)) {
        const next = readNextPhysicalBarBoundary({ beat: boundary, includeCurrent: false });
        if (next === null) return 'clock' as const;
        startTime += secondsBetweenBeats(changes, boundary, Math.min(next, loopEnd), tempo);
        startFrame = Math.round(startTime * sampleRate);
        boundary = next >= loopEnd ? loopStart : next;
    }
    if (boundary < loopStart) {
        const runUpTempo = getConstantTempoInRange(changes, boundary, loopStart, tempo);
        const runUpMeter = getTimeSignatureSegmentAtBeat(meterChanges, boundary, numerator, denominator);
        if (
            runUpTempo !== cycleTempo ||
            runUpMeter.numerator !== meter.numerator ||
            runUpMeter.denominator !== meter.denominator ||
            runUpMeter.endBeat < loopStart
        ) {
            return 'looping' as const;
        }
    }
    const endFrame = Math.round((startFrame / sampleRate + bufferDuration / rate) * sampleRate);
    if (endFrame <= startFrame) return 'clock' as const;
    return [
        { startTime: startFrame / sampleRate, endTime: endFrame / sampleRate, sourceOffset: 0, playbackRate: rate },
    ] as const;
}
