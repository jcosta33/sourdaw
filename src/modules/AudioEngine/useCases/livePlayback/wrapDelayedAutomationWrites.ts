/**
 * Place a compensated strip's automation writes across a loop seam (#7610, #7689).
 *
 * Every shifted time is recomputed from whole frames so folded stamps land on
 * exact sample frames without floating-point subtraction drift. A ramp crossing
 * the loop end (landing strictly before the delayed loop end) is split at the
 * loop end with its interpolated value, and the loop span folds the overhang
 * behind an opening `step` at that cut value so the engine's leftover
 * `RampedParam.active` is cleared across the wrap. The post-seam ramp starts
 * one frame after that step so `RampedParam::cancel_stale` does not cancel it.
 */

import { type AudioGraphParameterWrite, type AudioGraphRampWrite } from '../../models/AudioGraphBackend';

import { floorDivideFrames } from './floorDivideFrames';
import { loopSeamFrames, type LoopSeamFrames } from './loopSeamFrames';
import { writeStartSeconds } from './nativeLiveAutomationWriterState';
import { secondsToFrames } from './secondsToFrames';

type WrapDelayedAutomationWritesInput = Readonly<{
    writes: readonly AudioGraphParameterWrite[];
    span: Readonly<{ startSeconds: number; endSeconds: number; wrapsOverhang: boolean }>;
    delaySeconds: number;
    sampleRate: number;
}>;

type TrackedValue =
    | Readonly<{ kind: 'constant'; value: number }>
    | Readonly<{ kind: 'ramp'; startFrame: number; landFrame: number; from: number; to: number }>;

function readTrackedValueAt(tracked: TrackedValue | null, frame: number): number | null {
    if (tracked === null) {
        return null;
    }
    if (tracked.kind === 'constant') {
        return tracked.value;
    }
    if (frame <= tracked.startFrame) {
        return tracked.from;
    }
    if (frame >= tracked.landFrame) {
        return tracked.to;
    }
    return (
        tracked.from +
        ((tracked.to - tracked.from) * (frame - tracked.startFrame)) / (tracked.landFrame - tracked.startFrame)
    );
}

function advanceTrackedValue(
    tracked: TrackedValue | null,
    write: AudioGraphParameterWrite,
    startFrame: number,
    sampleRate: number
): TrackedValue | null {
    if (write.shape === 'step' || write.shape === 'smoothed') {
        return { kind: 'constant', value: write.value };
    }
    if (write.shape === 'hold') {
        const held = readTrackedValueAt(tracked, startFrame);
        return held === null ? null : { kind: 'constant', value: held };
    }
    const landFrame = secondsToFrames(write.landTime, sampleRate);
    const from = readTrackedValueAt(tracked, startFrame);
    if (from === null || landFrame <= startFrame) {
        return { kind: 'constant', value: write.value };
    }
    return { kind: 'ramp', startFrame, landFrame, from, to: write.value };
}

function shiftWriteByFrames(
    write: AudioGraphParameterWrite,
    shiftFrames: number,
    sampleRate: number
): AudioGraphParameterWrite {
    if (shiftFrames === 0) {
        return write;
    }
    if (write.shape === 'ramp-to') {
        return {
            ...write,
            startTime: (secondsToFrames(write.startTime, sampleRate) + shiftFrames) / sampleRate,
            landTime: (secondsToFrames(write.landTime, sampleRate) + shiftFrames) / sampleRate,
        };
    }
    return { ...write, time: (secondsToFrames(write.time, sampleRate) + shiftFrames) / sampleRate };
}

function sortWritesChronologically(writes: readonly AudioGraphParameterWrite[]): AudioGraphParameterWrite[] {
    const indexed = writes.map((write, index) => ({ write, index, start: writeStartSeconds(write) }));
    const sorted = indexed.sort((left, right) => left.start - right.start || left.index - right.index);
    return sorted.map((entry) => entry.write);
}

type RampSpan = Readonly<{ from: number; to: number; startFrame: number; landFrame: number }>;

function interpolateValueAtFrame(span: RampSpan, boundaryFrame: number): number {
    return span.from + ((span.to - span.from) * (boundaryFrame - span.startFrame)) / (span.landFrame - span.startFrame);
}

function clipEntryPassRamps(
    chronological: readonly AudioGraphParameterWrite[],
    endSeconds: number,
    delaySeconds: number,
    sampleRate: number
): readonly AudioGraphParameterWrite[] {
    const endFrame = secondsToFrames(endSeconds, sampleRate);
    const overhangEndFrame = endFrame + secondsToFrames(delaySeconds, sampleRate);
    const result: AudioGraphParameterWrite[] = [];
    let tracked: TrackedValue | null = null;
    for (const write of chronological) {
        const startFrame = secondsToFrames(writeStartSeconds(write), sampleRate);
        const landFrame = write.shape === 'ramp-to' ? secondsToFrames(write.landTime, sampleRate) : startFrame;
        const isDroppedRamp = write.shape === 'ramp-to' && (startFrame >= endFrame || landFrame >= overhangEndFrame);
        const from = write.shape === 'ramp-to' ? readTrackedValueAt(tracked, startFrame) : null;
        if (!isDroppedRamp) {
            tracked = advanceTrackedValue(tracked, write, startFrame, sampleRate);
        }
        if (write.shape !== 'ramp-to') {
            result.push(write);
            continue;
        }
        const crossesIntoOverhang = startFrame < endFrame && landFrame > endFrame && landFrame < overhangEndFrame;
        if (crossesIntoOverhang && from !== null) {
            const cutValue = interpolateValueAtFrame({ from, to: write.value, startFrame, landFrame }, endFrame);
            result.push({ ...write, value: cutValue, landTime: endFrame / sampleRate });
            continue;
        }
        result.push(write);
    }
    return result;
}

function splitCrossingRamp(
    write: AudioGraphRampWrite,
    from: number,
    seam: LoopSeamFrames,
    sampleRate: number
): AudioGraphParameterWrite[] {
    const startFrame = secondsToFrames(write.startTime, sampleRate);
    const landFrame = secondsToFrames(write.landTime, sampleRate);
    const startLap = floorDivideFrames(startFrame - seam.startFrame, seam.lengthFrames);
    const boundaryFrame = seam.startFrame + (startLap + 1) * seam.lengthFrames;
    const cutValue = interpolateValueAtFrame({ from, to: write.value, startFrame, landFrame }, boundaryFrame);
    const preSeamStart = startLap === 0 ? write.startTime : (startFrame - startLap * seam.lengthFrames) / sampleRate;
    const secondLandFrame = landFrame - (startLap + 1) * seam.lengthFrames;
    let postSeamTail: AudioGraphParameterWrite;
    if (secondLandFrame <= seam.startFrame + 1) {
        postSeamTail = { shape: 'step', value: write.value, time: secondLandFrame / sampleRate };
    } else {
        postSeamTail = {
            shape: 'ramp-to',
            value: write.value,
            startTime: (seam.startFrame + 1) / sampleRate,
            landTime: secondLandFrame / sampleRate,
        };
    }
    return [
        { shape: 'ramp-to', value: cutValue, startTime: preSeamStart, landTime: seam.endFrame / sampleRate },
        { shape: 'step', value: cutValue, time: seam.startFrame / sampleRate },
        postSeamTail,
    ];
}

function placeLoopWrite(
    write: AudioGraphParameterWrite,
    from: number | null,
    seam: LoopSeamFrames,
    sampleRate: number
): AudioGraphParameterWrite[] {
    const startFrame = secondsToFrames(writeStartSeconds(write), sampleRate);
    if (startFrame < seam.cutFrame || startFrame >= seam.overhangEndFrame) {
        return [];
    }
    const startLap = floorDivideFrames(startFrame - seam.startFrame, seam.lengthFrames);
    if (write.shape !== 'ramp-to') {
        return [shiftWriteByFrames(write, -startLap * seam.lengthFrames, sampleRate)];
    }
    const landFrame = secondsToFrames(write.landTime, sampleRate);
    if (landFrame >= seam.overhangEndFrame) {
        return [];
    }
    const boundaryFrame = seam.startFrame + (startLap + 1) * seam.lengthFrames;
    if (landFrame <= boundaryFrame) {
        return [shiftWriteByFrames(write, -startLap * seam.lengthFrames, sampleRate)];
    }
    if (from === null) {
        return [];
    }
    return splitCrossingRamp(write, from, seam, sampleRate);
}

export function wrapDelayedAutomationWrites(
    input: WrapDelayedAutomationWritesInput
): readonly AudioGraphParameterWrite[] {
    const { writes, span, delaySeconds, sampleRate } = input;
    const chronological = sortWritesChronologically(writes);
    if (!span.wrapsOverhang) {
        return clipEntryPassRamps(chronological, span.endSeconds, delaySeconds, sampleRate);
    }
    const seam = loopSeamFrames(span, delaySeconds, sampleRate);
    // A loop of no length has no seam to carry a write across.
    if (seam.lengthFrames <= 0) {
        return writes;
    }
    const result: AudioGraphParameterWrite[] = [];
    let tracked: TrackedValue | null = null;
    for (const write of chronological) {
        const startFrame = secondsToFrames(writeStartSeconds(write), sampleRate);
        const isDroppedLoopRamp =
            write.shape === 'ramp-to' && secondsToFrames(write.landTime, sampleRate) >= seam.overhangEndFrame;
        const from = write.shape === 'ramp-to' ? readTrackedValueAt(tracked, startFrame) : null;
        if (startFrame < seam.overhangEndFrame && !isDroppedLoopRamp) {
            tracked = advanceTrackedValue(tracked, write, startFrame, sampleRate);
        }
        result.push(...placeLoopWrite(write, from, seam, sampleRate));
    }
    return result;
}
