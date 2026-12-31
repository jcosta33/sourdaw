import { type Clip, getWarpState } from '#/modules/Arrangement/stores';
import { type TempoSourceClock } from '#/modules/Transport/stores';
import { type WarpStateLike } from '#/utils/audioWarpMap';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { buildWaveformTimeline } from '../../../helpers/waveformTimeline';
import { resolveSnapStepsPerBeat } from '../../../renderers/pianoRoll/gridRenderer';

import { kneadSecondsToX, type KneadView } from './kneadEditorModel';

/** A beat read this far before an end still belongs to the pass that ends there. */
const END_EPSILON_BEATS = 1e-6;

/** Where the clip's beats are heard in its source, for the first pass of a loop. */
export type KneadBeatAxis = {
    fromBeat: number;
    toBeat: number;
    heardSourceSecondsAt: (beat: number) => number | null;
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
    /** The first beat of the cell: the beat itself, or a clip's start inside it. */
    lowBeat: number;
    fromX: number;
    toX: number;
    /** Zero where the beat has no width to show. */
    beatWidth: number;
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
    };
}

function kneadBeatX(axis: KneadBeatAxis, view: KneadView, beat: number): number | null {
    const readBeat = Math.min(beat, axis.toBeat - END_EPSILON_BEATS);
    const seconds = axis.heardSourceSecondsAt(readBeat);
    if (seconds === null) {
        return null;
    }
    return kneadSecondsToX(view, seconds);
}

function snapXs(axis: KneadBeatAxis, view: KneadView, beat: number, beatWidth: number): number[] {
    const steps = resolveSnapStepsPerBeat({ beatWidth, gridSnap: 0.25 });
    const xs: number[] = [];
    for (let step = 1; step < steps; step++) {
        const snapBeat = beat + step / steps;
        if (snapBeat < axis.fromBeat || snapBeat > axis.toBeat) {
            continue;
        }
        const x = kneadBeatX(axis, view, snapBeat);
        if (x !== null) {
            xs.push(x);
        }
    }
    return xs;
}

export function resolveKneadBeatCells(axis: KneadBeatAxis | null, view: KneadView): KneadBeatCell[] {
    if (!axis) {
        return [];
    }
    const cells: KneadBeatCell[] = [];
    let beatWidth = 0;
    for (let beat = Math.floor(axis.fromBeat); beat <= axis.toBeat; beat++) {
        const lowBeat = Math.max(beat, axis.fromBeat);
        const highBeat = Math.min(beat + 1, axis.toBeat);
        const fromX = kneadBeatX(axis, view, lowBeat);
        if (fromX === null) {
            continue;
        }
        const endX = kneadBeatX(axis, view, highBeat);
        let toX = fromX;
        if (highBeat > lowBeat && endX !== null) {
            beatWidth = (endX - fromX) / (highBeat - lowBeat);
            toX = endX;
        }
        if (toX < 0 || fromX > view.width) {
            continue;
        }
        cells.push({ beat, lowBeat, fromX, toX, beatWidth, snapXs: snapXs(axis, view, beat, beatWidth) });
    }
    return cells;
}
