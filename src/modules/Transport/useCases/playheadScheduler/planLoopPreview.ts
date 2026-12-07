import { boundStretchRatio } from '#/utils/stretchRatioBound';

import {
    beatAtSecondsFromAnchor,
    getConstantTempoInRange,
    getTempoAtBeat,
    secondsBetweenBeats,
    splitRangeAtTempoChanges,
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

type Cycle = { tempo: number; firstBar: number; step: { beat: number; tempo: number } | null };

function readCycle(input: LoopPlan): Cycle | null {
    const { changes, meterChanges, tempo, numerator, denominator, loopStart, loopEnd } = input;
    if (!validCycleInput(input)) {
        return null;
    }
    const meter = getTimeSignatureSegmentAtBeat(meterChanges, loopStart, numerator, denominator);
    const firstBar = readNextPhysicalBarBoundary({ beat: loopStart, includeCurrent: true });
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
    const cutsAtEnd = meterChanges.some((change) => change.beat === loopEnd) && !endsOnBar;
    if (firstBar === null || firstBar >= loopEnd || cutsAtEnd || !compatibleMarkers) {
        return null;
    }
    const constantTempo = getConstantTempoInRange(changes, loopStart, loopEnd, tempo);
    if (constantTempo !== null) {
        return { tempo: constantTempo, firstBar, step: null };
    }
    const firstTempo = getTempoAtBeat(changes, loopStart, tempo);
    const step = splitRangeAtTempoChanges(changes, loopStart, loopEnd)
        .slice(1)
        .find(({ fromBeat }) => getTempoAtBeat(changes, fromBeat, tempo) !== firstTempo);
    if (!step || getConstantTempoInRange(changes, loopStart, step.fromBeat, tempo) !== firstTempo) {
        return null;
    }
    const stepTempo = getConstantTempoInRange(changes, step.fromBeat, loopEnd, tempo);
    return stepTempo === null ? null : { tempo: firstTempo, firstBar, step: { beat: step.fromBeat, tempo: stepTempo } };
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
    if (cycle.step !== null) {
        return planSteppedCycle(input, { boundary, startTime, firstTempo: cycle.tempo, step: cycle.step });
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

type Step = { beat: number; tempo: number };
type Segment = { startTime: number; endTime: number; sourceOffset: number; playbackRate: number };
type Pass = { start: number; end: number; consumed: number; elapsed: number; wrapSeconds: number; stepSeconds: number };
type StepPlan = { input: LoopPlan; startTime: number; firstTempo: number; step: Step; segments: Segment[] };
type LaunchGeometry = { boundary: number; startTime: number; firstTempo: number; step: Step };
type PassTiming = { start: number; wrapSeconds: number; stepSeconds: number };

function passEndSeconds(plan: StepPlan, pass: Pass, beat: number): number {
    if (beat === plan.input.loopEnd) {
        return pass.wrapSeconds;
    }
    if (beat === plan.step.beat) {
        return pass.stepSeconds;
    }
    return secondsBetweenBeats(plan.input.changes, pass.start, beat, plan.input.tempo);
}

function appendPass(plan: StepPlan, pass: Pass): 'source-tempo' | null {
    const { input, startTime, firstTempo, step, segments } = plan;
    const { sampleRate, sourceBpm } = input;
    const ranges: [number, number][] = [[pass.start, pass.end]];
    if (step.beat > pass.start && step.beat < pass.end) {
        ranges.splice(0, 1, [pass.start, step.beat], [step.beat, pass.end]);
    }
    for (const [fromBeat, toBeat] of ranges) {
        const playbackRate = (fromBeat < step.beat ? firstTempo : step.tempo) / sourceBpm;
        if (!Number.isFinite(playbackRate) || playbackRate !== boundStretchRatio(playbackRate)) {
            return 'source-tempo';
        }
        const previous = segments.at(-1);
        let startFrame = Math.round((startTime + pass.elapsed) * sampleRate);
        if (previous) {
            startFrame = Math.round(previous.endTime * sampleRate);
        }
        const endFrame = Math.round((startTime + pass.elapsed + passEndSeconds(plan, pass, toBeat)) * sampleRate);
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
    const { boundary, startTime, firstTempo, step } = geometry;
    const { changes, loopStart, loopEnd, tempo, sourceBpm, bufferDuration } = input;
    const sourceBeats = beatAtSecondsFromAnchor([], 0, bufferDuration, sourceBpm);
    const firstLength = loopEnd - boundary;
    const cycleLength = loopEnd - loopStart;
    const passCount = 1 + Math.ceil(Math.max(0, sourceBeats - firstLength) / cycleLength);
    if (!Number.isFinite(passCount) || passCount * 2 > MAX_PREVIEW_SEGMENTS) {
        return 'looping' as const;
    }
    const firstTiming: PassTiming = {
        start: boundary,
        wrapSeconds: secondsBetweenBeats(changes, boundary, loopEnd, tempo),
        stepSeconds: boundary < step.beat ? secondsBetweenBeats(changes, boundary, step.beat, tempo) : 0,
    };
    const cycleTiming: PassTiming = {
        start: loopStart,
        wrapSeconds: secondsBetweenBeats(changes, loopStart, loopEnd, tempo),
        stepSeconds: secondsBetweenBeats(changes, loopStart, step.beat, tempo),
    };
    const plan: StepPlan = { input, startTime, firstTempo, step, segments: [] };
    for (let index = 0; index < passCount; index++) {
        const first = index === 0;
        const timing = first ? firstTiming : cycleTiming;
        const consumed = first ? 0 : firstLength + (index - 1) * cycleLength;
        const pass: Pass = {
            ...timing,
            end: Math.min(loopEnd, timing.start + (sourceBeats - consumed)),
            consumed,
            elapsed: first ? 0 : firstTiming.wrapSeconds + (index - 1) * cycleTiming.wrapSeconds,
        };
        if (pass.end <= pass.start) {
            break;
        }
        const refusal = appendPass(plan, pass);
        if (refusal) {
            return refusal;
        }
    }
    const [first, ...rest] = plan.segments;
    return first ? ([first, ...rest] as const) : ('clock' as const);
}
