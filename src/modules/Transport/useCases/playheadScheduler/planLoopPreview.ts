import { boundStretchRatio } from '#/utils/stretchRatioBound';

import {
    beatAtSecondsFromAnchor,
    getConstantTempoInRange,
    getFlatTempoSpans,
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

type Span = { fromBeat: number; toBeat: number; tempo: number };
type Cycle = { tempo: number; firstBar: number; spans: Span[] };

function readCycleMeter(input: LoopPlan): boolean | null {
    const { meterChanges, loopStart, loopEnd, numerator, denominator } = input;
    const markers = meterChanges
        .filter((change) => change.beat > loopStart && change.beat < loopEnd)
        .sort((a, b) => a.beat - b.beat);
    const initial = getTimeSignatureSegmentAtBeat(meterChanges, loopStart, numerator, denominator);
    let outgoing = { startBeat: initial.startBeat, numerator: initial.numerator, denominator: initial.denominator };
    let changedMeter = false;
    for (const [index, marker] of markers.entries()) {
        if (markers[index + 1]?.beat === marker.beat) {
            continue;
        }
        if (!getBarAtBeat([], marker.beat - outgoing.startBeat, outgoing.numerator, outgoing.denominator).opensBar) {
            return null;
        }
        if (marker.numerator !== outgoing.numerator || marker.denominator !== outgoing.denominator) {
            if (changedMeter) {
                return null;
            }
            changedMeter = true;
        }
        outgoing = {
            startBeat: marker.beat,
            numerator: marker.numerator,
            denominator: marker.denominator,
        };
    }
    return changedMeter;
}

function readCycle(input: LoopPlan): Cycle | null {
    const { changes, meterChanges, tempo, numerator, denominator, loopStart, loopEnd } = input;
    if (!validCycleInput(input)) {
        return null;
    }
    const firstBar = readNextPhysicalBarBoundary({ beat: loopStart, includeCurrent: true });
    const endsOnBar = getBarAtBeat(
        meterChanges.filter((change) => change.beat < loopEnd),
        loopEnd,
        numerator,
        denominator
    ).opensBar;
    const cutsAtEnd = meterChanges.some((change) => change.beat === loopEnd) && !endsOnBar;
    if (firstBar === null || firstBar >= loopEnd || cutsAtEnd) {
        return null;
    }
    const changedMeter = readCycleMeter(input);
    if (changedMeter === null) {
        return null;
    }
    const constantTempo = getConstantTempoInRange(changes, loopStart, loopEnd, tempo);
    if (constantTempo !== null) {
        return {
            tempo: constantTempo,
            firstBar,
            spans: [{ fromBeat: loopStart, toBeat: loopEnd, tempo: constantTempo }],
        };
    }
    if (changedMeter) {
        return null;
    }
    const spans = getFlatTempoSpans(changes, loopStart, loopEnd, {
        defaultTempo: tempo,
        maxSpans: MAX_PREVIEW_SEGMENTS,
    });
    if (!spans) {
        return null;
    }
    const first = spans[0];
    return first ? { tempo: first.tempo, firstBar, spans } : null;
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

function findLoopStart(
    input: LoopPlan,
    firstBar: number
): { startFrame: number; startTime: number; boundary: number } | null {
    const { changes, tempo, loopStart, loopEnd, sampleRate, currentTime, lead } = input;
    const anchorBeat = playheadClockRef.beat;
    const anchorTime = playheadClockRef.audioTimeSeconds;
    const seam = playheadClockRef.pendingLoopSeam;
    const naturalSeam = anchorTime + secondsBetweenBeats(changes, anchorBeat, loopEnd, tempo);
    const seamTime =
        seam && seam.loopStart === loopStart && seam.loopEnd === loopEnd ? seam.audioTimeSeconds : naturalSeam;
    const cycleSeconds = secondsBetweenBeats(changes, loopStart, loopEnd, tempo);
    const earliestFrame = Math.round(currentTime * sampleRate) + Math.ceil(lead * sampleRate);
    // A boundary in the lower half of this frame still rounds to the admissible frame.
    const earliest = (earliestFrame - 0.5) / sampleRate;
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
    if (boundary < loopEnd && Math.round(startTime * sampleRate) < earliestFrame) {
        const next = readNextPhysicalBarBoundary({ beat: boundary, includeCurrent: false });
        if (next === null) {
            return null;
        }
        startTime += secondsBetweenBeats(changes, boundary, next, tempo);
        boundary = next;
    }
    if (boundary >= loopEnd) {
        const nextSeam =
            earliest < seamTime ? seamTime : positionTime + secondsBetweenBeats(changes, position, loopEnd, tempo);
        boundary = firstBar;
        startTime = nextSeam + secondsBetweenBeats(changes, loopStart, boundary, tempo);
    }
    const startFrame = Math.round(startTime * sampleRate);
    return { startFrame, startTime, boundary };
}

/** Plan one continuous source against the scheduler's committed cycle. */
export function planLoopPreview(input: LoopPlan) {
    const { sourceBpm, bufferDuration, sampleRate } = input;
    const cycle = readCycle(input);
    if (cycle === null) {
        return 'looping' as const;
    }
    const rate = cycle.tempo / sourceBpm;
    if (!Number.isFinite(rate) || rate !== boundStretchRatio(rate)) {
        return 'source-tempo' as const;
    }
    const start = findLoopStart(input, cycle.firstBar);
    if (!start) {
        return 'clock' as const;
    }
    const { startFrame, startTime, boundary } = start;
    if (!compatibleRunUp(input, boundary, cycle.tempo)) {
        return 'looping' as const;
    }
    if (cycle.spans.length > 1) {
        return planSteppedCycle(input, { boundary, startTime, spans: cycle.spans });
    }
    const endFrame = Math.round((startFrame / sampleRate + bufferDuration / rate) * sampleRate);
    if (endFrame <= startFrame) {
        return 'clock' as const;
    }
    return [
        { startTime: startFrame / sampleRate, endTime: endFrame / sampleRate, sourceOffset: 0, playbackRate: rate },
    ] as const;
}

// Each run allocates a Web Audio source. Bound eager preview expansion to the
// existing project loop projection's 4096-iteration ceiling.
const MAX_PREVIEW_SEGMENTS = 4096;

type Segment = { startTime: number; endTime: number; sourceOffset: number; playbackRate: number };
type LaunchGeometry = { boundary: number; startTime: number; spans: Span[] };

type Pass = { start: number; end: number; consumed: number; elapsed: number; ends: number[] };
type SpanPlan = { input: LoopPlan; geometry: LaunchGeometry; segments: Segment[] };

function appendPass(plan: SpanPlan, pass: Pass): 'source-tempo' | null {
    const { input, geometry, segments } = plan;
    const { changes, tempo, sourceBpm, sampleRate } = input;
    const { boundary, startTime, spans } = geometry;
    for (const [index, span] of spans.entries()) {
        const fromBeat = Math.max(pass.start, index === 0 ? Math.min(boundary, span.fromBeat) : span.fromBeat);
        const toBeat = Math.min(pass.end, span.toBeat);
        if (toBeat <= fromBeat) {
            continue;
        }
        const playbackRate = span.tempo / sourceBpm;
        if (!Number.isFinite(playbackRate) || playbackRate !== boundStretchRatio(playbackRate)) {
            return 'source-tempo';
        }
        const previous = segments.at(-1);
        let startFrame = Math.round(startTime * sampleRate);
        if (previous) {
            startFrame = Math.round(previous.endTime * sampleRate);
        }
        let endSeconds = pass.ends[index];
        if (toBeat !== span.toBeat || endSeconds === undefined) {
            endSeconds = secondsBetweenBeats(changes, pass.start, toBeat, tempo);
        }
        const endFrame = Math.round((startTime + pass.elapsed + endSeconds) * sampleRate);
        if (endFrame > startFrame) {
            segments.push({
                startTime: startFrame / sampleRate,
                endTime: endFrame / sampleRate,
                sourceOffset: secondsBetweenBeats([], 0, pass.consumed + (fromBeat - pass.start), sourceBpm),
                playbackRate,
            });
        }
    }
    return null;
}

function planSteppedCycle(input: LoopPlan, geometry: LaunchGeometry) {
    const { boundary, spans } = geometry;
    const { changes, loopStart, loopEnd, tempo, sourceBpm, bufferDuration } = input;
    const sourceBeats = beatAtSecondsFromAnchor([], 0, bufferDuration, sourceBpm);
    const firstLength = loopEnd - boundary;
    const cycleLength = loopEnd - loopStart;
    const passCount = 1 + Math.ceil(Math.max(0, sourceBeats - firstLength) / cycleLength);
    if (!Number.isFinite(passCount) || passCount * spans.length > MAX_PREVIEW_SEGMENTS) {
        return 'looping' as const;
    }
    const firstSeconds = secondsBetweenBeats(changes, boundary, loopEnd, tempo);
    const cycleSeconds = secondsBetweenBeats(changes, loopStart, loopEnd, tempo);
    const firstEnds = spans.map(({ toBeat }) => secondsBetweenBeats(changes, boundary, toBeat, tempo));
    const cycleEnds = spans.map(({ toBeat }) => secondsBetweenBeats(changes, loopStart, toBeat, tempo));
    const plan: SpanPlan = { input, geometry, segments: [] };
    for (let index = 0; index < passCount; index++) {
        const first = index === 0;
        const start = first ? boundary : loopStart;
        const consumed = first ? 0 : firstLength + (index - 1) * cycleLength;
        const pass: Pass = {
            start,
            consumed,
            end: Math.min(loopEnd, start + (sourceBeats - consumed)),
            elapsed: first ? 0 : firstSeconds + (index - 1) * cycleSeconds,
            ends: first ? firstEnds : cycleEnds,
        };
        const refusal = appendPass(plan, pass);
        if (refusal) {
            return refusal;
        }
    }
    const [first, ...rest] = plan.segments;
    return first ? ([first, ...rest] as const) : ('clock' as const);
}
