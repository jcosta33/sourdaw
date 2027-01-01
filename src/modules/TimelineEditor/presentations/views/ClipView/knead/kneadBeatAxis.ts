import { type Clip, getWarpState } from '#/modules/Arrangement/stores';
import { type TempoSourceClock } from '#/modules/Transport/stores';
import { type WarpStateLike } from '#/utils/audioWarpMap';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { buildWaveformTimeline } from '../../../helpers/waveformTimeline';
import { resolveSnapStepsPerBeat } from '../../../renderers/pianoRoll/gridRenderer';

import { kneadSecondsToX, type KneadView } from './kneadEditorModel';

/** A beat read this far inside an end of a stretch is still on the stretch's own side of it. */
const END_EPSILON_BEATS = 1e-6;

/** Where the clip's beats are heard in its source, for the first pass of a loop. */
export type KneadBeatAxis = {
    fromBeat: number;
    toBeat: number;
    heardSourceSecondsAt: (beat: number) => number | null;
    /** The same read, also where it falls outside the recording. */
    sourceSecondsAt: (beat: number) => number | null;
    sourceDurationSeconds: number;
    /** The beats at which the source is taken up anew, where the read jumps. */
    restartBeats: readonly number[];
};

export type KneadBeatAxisSource = {
    clip: Clip | undefined;
    warpState: WarpStateLike | undefined;
    sourceDurationSeconds: number;
    clock: TempoSourceClock;
};

/** The part of one beat that is on the display. */
export type KneadBeatCell = {
    beat: number;
    /** Where the cell begins: the beat itself, a clip's start inside it, or a restart of the source. */
    lowBeat: number;
    fromX: number;
    /** Where the cell ends, or where the recording ends inside it. */
    toX: number;
    /** Zero where the beat has no width to show. */
    beatWidth: number;
    /** False for a cell that does not begin its beat, or whose beat begins before the recording. */
    hasBeatLine: boolean;
    snapXs: number[];
};

export function buildKneadBeatAxis(source: KneadBeatAxisSource): KneadBeatAxis | null {
    const { clip, clock, sourceDurationSeconds } = source;
    if (!clip) {
        return null;
    }
    const timeline = buildWaveformTimeline({
        clip,
        warpState: source.warpState ?? getWarpState(clip.id),
        sourceDurationSeconds,
        clock,
    });
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });

    return {
        fromBeat: clip.startBeat,
        toBeat: Math.min(clip.endBeat, clip.startBeat + loopLengthBeats),
        heardSourceSecondsAt: timeline.heardSourceSecondsAt,
        sourceSecondsAt: timeline.passSourceSecondsAt,
        sourceDurationSeconds,
        restartBeats: timeline.firstPassBeats,
    };
}

/** One run of beats that reads the source on without a jump, inside a single beat. */
type BeatStretch = { beat: number; lowBeat: number; highBeat: number };

function resolveStretches(axis: KneadBeatAxis): BeatStretch[] {
    const stretches: BeatStretch[] = [];
    for (let beat = Math.floor(axis.fromBeat); beat <= axis.toBeat; beat++) {
        const lowBeat = Math.max(beat, axis.fromBeat);
        const highBeat = Math.min(beat + 1, axis.toBeat);
        const restarts = axis.restartBeats.filter(
            (restart) => restart > lowBeat + END_EPSILON_BEATS && restart < highBeat - END_EPSILON_BEATS
        );
        let from = lowBeat;
        for (const edge of [...restarts, highBeat]) {
            stretches.push({ beat, lowBeat: from, highBeat: edge });
            from = edge;
        }
    }
    return stretches;
}

/** A stretch's two ends, each read from the stretch's own side, with whether any of it is heard. */
type StretchRead = {
    lowRead: number;
    highRead: number;
    fromX: number;
    endX: number;
    isHeard: boolean;
    startsInSource: boolean;
};

function readStretch(axis: KneadBeatAxis, view: KneadView, { lowBeat, highBeat }: BeatStretch): StretchRead | null {
    // A restart may lie a rounding error after the stretch's first beat, too close to split off.
    const lowRead = Math.min(lowBeat + END_EPSILON_BEATS, axis.toBeat - END_EPSILON_BEATS);
    const highRead = Math.max(lowRead, highBeat - END_EPSILON_BEATS);
    const startSeconds = axis.sourceSecondsAt(lowRead);
    const endSeconds = axis.sourceSecondsAt(highRead);
    if (startSeconds === null || endSeconds === null) {
        return null;
    }
    let isHeard = endSeconds > 0 && startSeconds < axis.sourceDurationSeconds;
    if (highBeat <= lowBeat) {
        isHeard = startSeconds >= 0 && startSeconds <= axis.sourceDurationSeconds;
    }
    const fromX = kneadSecondsToX(view, startSeconds);
    const endX = kneadSecondsToX(view, endSeconds);
    return { lowRead, highRead, fromX, endX, isHeard, startsInSource: startSeconds >= 0 };
}

function snapXs(axis: KneadBeatAxis, view: KneadView, stretch: BeatStretch, beatWidth: number): number[] {
    const steps = resolveSnapStepsPerBeat({ beatWidth, gridSnap: 0.25 });
    const xs: number[] = [];
    for (let step = 1; step < steps; step++) {
        const snapBeat = stretch.beat + step / steps;
        if (snapBeat < stretch.lowBeat || snapBeat >= stretch.highBeat) {
            continue;
        }
        // Where the sound ends on the line, nothing is heard just inside it, so the line's own beat is read.
        const seconds = axis.heardSourceSecondsAt(snapBeat + END_EPSILON_BEATS) ?? axis.heardSourceSecondsAt(snapBeat);
        if (seconds !== null) {
            xs.push(kneadSecondsToX(view, seconds));
        }
    }
    return xs;
}

export function resolveKneadBeatCells(axis: KneadBeatAxis | null, view: KneadView): KneadBeatCell[] {
    if (!axis) {
        return [];
    }
    const soundEndX = kneadSecondsToX(view, axis.sourceDurationSeconds);
    const cells: KneadBeatCell[] = [];
    let beatWidth = 0;
    for (const stretch of resolveStretches(axis)) {
        const read = readStretch(axis, view, stretch);
        if (!read?.isHeard) {
            continue;
        }
        const { beat, lowBeat, highBeat } = stretch;
        const { fromX } = read;
        let toX = fromX;
        if (read.highRead > read.lowRead) {
            beatWidth = (read.endX - fromX) / (read.highRead - read.lowRead);
            toX = Math.min(soundEndX, fromX + beatWidth * (highBeat - lowBeat));
        }
        if (toX < 0 || fromX > view.width) {
            continue;
        }
        cells.push({
            beat,
            lowBeat,
            fromX,
            toX,
            beatWidth,
            hasBeatLine: lowBeat === beat && read.startsInSource,
            snapXs: snapXs(axis, view, stretch, beatWidth),
        });
    }
    return cells;
}
