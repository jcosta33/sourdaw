import { createNativeRecordingCaptureClock } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import {
    captureGestureClock,
    playheadClockRef,
    playheadWrapCountRef,
    readNextPhysicalBarBoundary,
    tempoMapStore,
    timeSignatureMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { getConstantMeterInRange, secondsBetweenBeats } from '#/modules/Transport/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

type BarPosition = { beat: number; pass: number };
type Boundary = BarPosition & { frame: number };
type Transport = NonNullable<typeof transportStore.value>;
type TempoChanges = Parameters<typeof secondsBetweenBeats>[0];
type Cycle = { from: number; to: number };
type ClockPosition = {
    beat: number;
    pass: number;
    cycle: Cycle | null;
    browser: boolean;
    contextTimeAtBeat: (beat: number) => number;
    secondsBetween: (from: number, to: number) => number;
};

export function createLoopRecordClock(context: AudioContext, root: ReturnType<typeof captureProjectRootIdentity>) {
    const transport = transportStore.value;
    if (!transport?.isPlaying) {
        throw new Error('Roll the transport before queuing a loop.');
    }
    const roll = transport;
    const { loopStart, loopEnd } = roll;
    const tempoChanges = tempoMapStore.value?.changes ?? [];
    const meterChanges = timeSignatureMapStore.value?.changes ?? [];
    const generation = playheadClockRef.generation;
    const readPosition = createPositionReader(context, root, roll, tempoChanges);

    return { nextBoundary, fixedBoundaries, lengthBeats, recordedBeatsPerBar, isCurrent, subscribe };

    function currentPosition(): ClockPosition | null {
        if (
            captureProjectRootIdentity() !== root ||
            generation !== playheadClockRef.generation ||
            !sameRollingTimeline(transportStore.value, roll) ||
            !valuesEqual(tempoChanges, tempoMapStore.value?.changes ?? []) ||
            !valuesEqual(meterChanges, timeSignatureMapStore.value?.changes ?? [])
        ) {
            return null;
        }
        return readPosition();
    }

    function isCurrent(boundary: Boundary): boolean {
        const position = currentPosition();
        return position !== null && (!position.browser || sameFrameCoordinate(position, boundary, context.sampleRate));
    }

    function nextBoundary(start?: Boundary): Boundary {
        const position = requirePosition(start);
        const next = start === undefined ? projectNextBar(position) : projectClosingBar(position);
        return dateBoundary(position, next, start);
    }

    function fixedBoundaries(barCount: number) {
        const position = requirePosition();
        const first = projectNextBar(position);
        const start = dateBoundary(position, first);
        let last = first;
        for (let remaining = barCount; remaining > 0; remaining--) {
            last = projectClosingBar({ ...last, cycle: position.cycle });
        }
        return { start, end: dateBoundary(position, last, start) };
    }

    function requirePosition(start?: Boundary): ClockPosition {
        const position = currentPosition();
        if (
            position === null ||
            (start && position.browser && !sameFrameCoordinate(position, start, context.sampleRate))
        ) {
            throw new Error('The transport clock is unavailable for quantized recording.');
        }
        return position;
    }

    function dateBoundary(position: ClockPosition, target: BarPosition, start?: Boundary): Boundary {
        const frame = Math.round(contextTimeAtBar(position, target) * context.sampleRate);
        if (
            !Number.isSafeInteger(frame) ||
            frame <= Math.round(context.currentTime * context.sampleRate) ||
            (start !== undefined && (frame <= start.frame || lengthBeats(start, target) <= 0))
        ) {
            throw new Error('The selected bar is too close to capture at its exact frame.');
        }
        return { ...target, frame };
    }

    function lengthBeats(start: Boundary, end: BarPosition): number {
        return end.beat - start.beat + (end.pass - start.pass) * (loopEnd - loopStart);
    }

    function recordedBeatsPerBar(start: Boundary, end: BarPosition): number | null {
        return resolveConstantMeterBeatsPerBar({
            spans: collectCoveredSpans(start, end, loopStart, loopEnd),
            changes: meterChanges,
            defaultNumerator: roll.timeSignatureNumerator,
            defaultDenominator: roll.timeSignatureDenominator,
        });
    }
}

export function resolveConstantMeterBeatsPerBar({
    spans,
    changes,
    defaultNumerator,
    defaultDenominator,
}: {
    spans: ReadonlyArray<readonly [number, number]>;
    changes: Parameters<typeof getConstantMeterInRange>[0]['changes'];
    defaultNumerator: number;
    defaultDenominator: number;
}): number | null {
    const firstSpan = spans[0];
    if (!firstSpan) {
        return null;
    }
    const firstMeter = getConstantMeterInRange({
        changes,
        fromBeat: firstSpan[0],
        toBeat: firstSpan[1],
        defaultNumerator,
        defaultDenominator,
    });
    if (!firstMeter) {
        return null;
    }
    for (const [fromBeat, toBeat] of spans.slice(1)) {
        const meter = getConstantMeterInRange({
            changes,
            fromBeat,
            toBeat,
            defaultNumerator,
            defaultDenominator,
        });
        if (!meter || meter.numerator !== firstMeter.numerator || meter.denominator !== firstMeter.denominator) {
            return null;
        }
    }
    const beatsPerBar = firstMeter.numerator * (4 / firstMeter.denominator);
    if (!Number.isFinite(beatsPerBar) || beatsPerBar <= 0) {
        return null;
    }
    return beatsPerBar;
}

function collectCoveredSpans(
    start: BarPosition,
    end: BarPosition,
    loopStart: number,
    loopEnd: number
): Array<[number, number]> {
    if (end.pass === start.pass) {
        return start.beat < end.beat ? [[start.beat, end.beat]] : [];
    }
    if (end.pass < start.pass) {
        return [];
    }
    const spans: Array<[number, number]> = [];
    if (start.beat < loopEnd) {
        spans.push([start.beat, loopEnd]);
    }
    if (end.pass - start.pass > 1 && loopStart < loopEnd) {
        spans.push([loopStart, loopEnd]);
    }
    if (end.beat > loopStart) {
        spans.push([loopStart, end.beat]);
    }
    return spans;
}

function subscribe(listener: () => void): () => void {
    const unsubscribeTransport = transportStore.subscribe(listener);
    const unsubscribeTempo = tempoMapStore.subscribe(listener);
    const unsubscribeMeter = timeSignatureMapStore.subscribe(listener);
    return () => {
        unsubscribeTransport();
        unsubscribeTempo();
        unsubscribeMeter();
    };
}

function sameRollingTimeline(current: Transport | null, base: Transport): boolean {
    return (
        current?.isPlaying === true &&
        current.playheadPosition === base.playheadPosition &&
        current.tempo === base.tempo &&
        current.timeSignatureNumerator === base.timeSignatureNumerator &&
        current.timeSignatureDenominator === base.timeSignatureDenominator &&
        current.isLooping === base.isLooping &&
        current.loopStart === base.loopStart &&
        current.loopEnd === base.loopEnd
    );
}

function sameFrameCoordinate(position: ClockPosition, boundary: Boundary, rate: number): boolean {
    const { contextTimeAtBeat, secondsBetween, cycle, pass } = position;
    const elapsedPasses = cycle ? (boundary.pass - pass) * secondsBetween(cycle.from, cycle.to) : 0;
    const projected = Math.round((contextTimeAtBeat(boundary.beat) + elapsedPasses) * rate);
    // Two integrations through the same grid can land on opposite sides of a half-frame tie.
    return Math.abs(projected - boundary.frame) <= 1;
}

function createPositionReader(context: AudioContext, root: string, roll: Transport, tempoChanges: TempoChanges) {
    const native = createNativeRecordingCaptureClock({
        identity: root,
        isCurrent: () => captureProjectRootIdentity() === root,
    });
    const carrier = native.read(context);
    const initial = carrier.carrier === 'native' && carrier.status === 'available' ? carrier.snapshot : null;
    return (): ClockPosition | null => {
        const reading = native.read(context);
        if (reading.carrier === 'browser') {
            return carrier.carrier === 'browser' ? browserPosition(roll, tempoChanges) : null;
        }
        if (
            !initial ||
            reading.status !== 'available' ||
            reading.snapshot.forwardAuthorized === false ||
            reading.snapshot.clockIdentity !== initial.clockIdentity ||
            reading.snapshot.admission.serial !== initial.admission.serial
        ) {
            return null;
        }
        return nativePosition(reading.snapshot, context.currentTime);
    };
}

function browserPosition(roll: Transport, tempoChanges: TempoChanges): ClockPosition | null {
    const { beat, audioTimeSeconds, pendingLoopSeam, seamsCrossed } = captureGestureClock();
    if (audioTimeSeconds === null) {
        return null;
    }
    const contextSeconds = audioTimeSeconds;
    const { isLooping, loopEnd, loopStart, tempo } = roll;
    const cycle = isLooping && loopEnd > loopStart && beat < loopEnd ? { from: loopStart, to: loopEnd } : null;
    return {
        beat,
        pass: playheadWrapCountRef.current + seamsCrossed,
        cycle,
        browser: true,
        contextTimeAtBeat,
        secondsBetween,
    };

    function contextTimeAtBeat(target: number): number {
        if (cycle && target === cycle.to && pendingLoopSeam && seamsCrossed === 0) {
            return pendingLoopSeam.audioTimeSeconds;
        }
        return contextSeconds + secondsBetween(beat, target);
    }

    function secondsBetween(from: number, to: number): number {
        return secondsBetweenBeats(tempoChanges, from, to, tempo);
    }
}

function nativePosition(
    snapshot: NonNullable<ReturnType<typeof createNativeRecordingCaptureClock>['last']>,
    renderContextSeconds: number
): ClockPosition {
    const { geometry, songSeconds, contextSeconds } = snapshot;
    const { loopStart, loopEnd, secondsAtBeat } = geometry;
    const seamSeconds = secondsAtBeat(loopEnd);
    const startSeconds = secondsAtBeat(loopStart);
    let cycle: Cycle | null = null;
    if (geometry.isLooping && loopEnd > loopStart && songSeconds < seamSeconds) {
        cycle = { from: loopStart, to: loopEnd };
    }
    const forwardSeconds = Math.max(0, renderContextSeconds - contextSeconds);
    const unfoldedSongSeconds = songSeconds + forwardSeconds;
    const period = seamSeconds - startSeconds;
    const wraps =
        cycle && unfoldedSongSeconds >= seamSeconds ? 1 + Math.floor((unfoldedSongSeconds - seamSeconds) / period) : 0;
    return {
        beat: geometry.beatAtSeconds(unfoldedSongSeconds - wraps * period),
        pass: snapshot.loopWraps + wraps,
        cycle,
        browser: false,
        contextTimeAtBeat: (target) => contextSeconds + (secondsAtBeat(target) - songSeconds) + wraps * period,
        secondsBetween: (from, to) => secondsAtBeat(to) - secondsAtBeat(from),
    };
}

function projectNextBar(position: Pick<ClockPosition, 'beat' | 'pass' | 'cycle'>): BarPosition {
    return projectBarAfter(position, false);
}

function projectClosingBar(position: Pick<ClockPosition, 'beat' | 'pass' | 'cycle'>): BarPosition {
    return projectBarAfter(position, true);
}

function projectBarAfter(
    { beat, pass, cycle }: Pick<ClockPosition, 'beat' | 'pass' | 'cycle'>,
    countLoopEndBarLine: boolean
): BarPosition {
    const nextBeat = readNextPhysicalBarBoundary({ beat, includeCurrent: false });
    if (nextBeat !== null && (!cycle || nextBeat < cycle.to)) {
        return { beat: nextBeat, pass };
    }
    if (cycle) {
        if (countLoopEndBarLine && nextBeat === cycle.to) {
            // A bar line on the loop end closes a bar that started earlier; count it at the next pass's loop start.
            return { beat: cycle.from, pass: pass + 1 };
        }
        const nextPassBeat = readNextPhysicalBarBoundary({ beat: cycle.from, includeCurrent: true });
        if (nextPassBeat !== null && nextPassBeat < cycle.to) {
            return { beat: nextPassBeat, pass: pass + 1 };
        }
    }
    throw new Error('The transport has no reachable bar line for this recording.');
}

function contextTimeAtBar({ pass, cycle, contextTimeAtBeat, secondsBetween }: ClockPosition, target: BarPosition) {
    if (!cycle || target.pass === pass) {
        return contextTimeAtBeat(target.beat);
    }
    // The first seam can already have an authoritative browser audio time.
    const fullPassesAfterSeam = target.pass - pass - 1;
    const period = secondsBetween(cycle.from, cycle.to);
    return contextTimeAtBeat(cycle.to) + fullPassesAfterSeam * period + secondsBetween(cycle.from, target.beat);
}
