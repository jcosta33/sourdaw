import { boundStretchRatio } from '#/utils/stretchRatioBound';

import {
    beatAtSecondsFromAnchor,
    getConstantTempoInRange,
    secondsBetweenBeats,
    type TempoChange,
} from '../../models/TempoMap';
import { getBarAtBeat, getTimeSignatureSegmentAtBeat, type TimeSignatureChange } from '../../models/TimeSignatureMap';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { readNextPhysicalBarBoundary } from '../../stores/readNextPhysicalBarBoundary';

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

function validCycleInput(input: LoopPlan): boolean {
    const { loopStart, loopEnd, currentTime, sampleRate, bufferDuration } = input;
    return (
        Number.isFinite(loopStart) &&
        Number.isFinite(loopEnd) &&
        loopStart >= 0 &&
        loopEnd > loopStart &&
        Number.isFinite(playheadClockRef.beat) &&
        playheadClockRef.beat < loopEnd &&
        Number.isFinite(playheadClockRef.audioTimeSeconds) &&
        Number.isFinite(currentTime) &&
        Number.isFinite(sampleRate) &&
        sampleRate > 0 &&
        Number.isFinite(bufferDuration) &&
        bufferDuration > 0
    );
}

function readCycleTempo(input: LoopPlan): number | null {
    const { changes, meterChanges, tempo, numerator, denominator, loopStart, loopEnd } = input;
    if (!validCycleInput(input)) {
        return null;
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
    const compatibleMarkers = meterChanges
        .filter((change) => change.beat > loopStart && change.beat < loopEnd)
        .every(
            (change) =>
                change.numerator === meter.numerator &&
                change.denominator === meter.denominator &&
                getBarAtBeat([], change.beat - meter.startBeat, meter.numerator, meter.denominator).opensBar
        );
    if (!startsOnBar || !endsOnBar || !compatibleMarkers) {
        return null;
    }
    return getConstantTempoInRange(changes, loopStart, loopEnd, tempo);
}

function compatibleRunUp(input: LoopPlan, boundary: number, cycleTempo: number): boolean {
    if (boundary >= input.loopStart) {
        return true;
    }
    const { changes, meterChanges, loopStart, tempo, numerator, denominator } = input;
    const cycleMeter = getTimeSignatureSegmentAtBeat(meterChanges, loopStart, numerator, denominator);
    const runUpMeter = getTimeSignatureSegmentAtBeat(meterChanges, boundary, numerator, denominator);
    return (
        getConstantTempoInRange(changes, boundary, loopStart, tempo) === cycleTempo &&
        runUpMeter.numerator === cycleMeter.numerator &&
        runUpMeter.denominator === cycleMeter.denominator &&
        runUpMeter.endBeat >= loopStart
    );
}

function findLoopStart(input: LoopPlan): { startFrame: number; boundary: number } | null {
    const { changes, tempo, loopStart, loopEnd, sampleRate, currentTime, lead } = input;
    const anchorBeat = playheadClockRef.beat;
    const anchorTime = playheadClockRef.audioTimeSeconds;
    const seam = playheadClockRef.pendingLoopSeam;
    const naturalSeam = anchorTime + secondsBetweenBeats(changes, anchorBeat, loopEnd, tempo);
    const seamTime =
        seam && seam.loopStart === loopStart && seam.loopEnd === loopEnd ? seam.audioTimeSeconds : naturalSeam;
    const cycleSeconds = secondsBetweenBeats(changes, loopStart, loopEnd, tempo);
    const earliestFrame = Math.round(currentTime * sampleRate) + Math.ceil(lead * sampleRate);
    const earliest = earliestFrame / sampleRate;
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
    if (boundary === null) {
        return null;
    }
    let startTime = positionTime + secondsBetweenBeats(changes, position, boundary, tempo);
    if (boundary >= loopEnd) {
        startTime =
            earliest < seamTime ? seamTime : positionTime + secondsBetweenBeats(changes, position, loopEnd, tempo);
        boundary = loopStart;
    }
    let startFrame = Math.round(startTime * sampleRate);
    if (startFrame < earliestFrame) {
        const next = readNextPhysicalBarBoundary({ beat: boundary, includeCurrent: false });
        if (next === null) {
            return null;
        }
        startTime += secondsBetweenBeats(changes, boundary, Math.min(next, loopEnd), tempo);
        startFrame = Math.round(startTime * sampleRate);
        boundary = next >= loopEnd ? loopStart : next;
    }
    return { startFrame, boundary };
}

/** Plan one continuous source against the scheduler's committed cycle. */
export function planLoopPreview(input: LoopPlan) {
    const { sourceBpm, bufferDuration, sampleRate } = input;
    const cycleTempo = readCycleTempo(input);
    if (cycleTempo === null) {
        return 'looping' as const;
    }
    const rate = cycleTempo / sourceBpm;
    if (!Number.isFinite(rate) || rate !== boundStretchRatio(rate)) {
        return 'source-tempo' as const;
    }
    const start = findLoopStart(input);
    if (!start) {
        return 'clock' as const;
    }
    const { startFrame, boundary } = start;
    if (!compatibleRunUp(input, boundary, cycleTempo)) {
        return 'looping' as const;
    }
    const endFrame = Math.round((startFrame / sampleRate + bufferDuration / rate) * sampleRate);
    if (endFrame <= startFrame) {
        return 'clock' as const;
    }
    return [
        { startTime: startFrame / sampleRate, endTime: endFrame / sampleRate, sourceOffset: 0, playbackRate: rate },
    ] as const;
}
