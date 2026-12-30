import { HarnessError } from './harnessError';

/** One probe: a click at `x` pixels along the ruler left the playhead at `beat`. */
export type RulerReading = { x: number; beat: number };

/** beat = offsetBeats + x * beatsPerPixel, valid while the ruler zoom and scroll stay put. */
export type RulerCalibration = { beatsPerPixel: number; offsetBeats: number };

export function fitCalibration(first: RulerReading, second: RulerReading): RulerCalibration {
    if (first.x === second.x) {
        throw new HarnessError('Ruler calibration needs two different click positions.');
    }
    const beatsPerPixel = (second.beat - first.beat) / (second.x - first.x);
    if (!(beatsPerPixel > 0) || !Number.isFinite(beatsPerPixel)) {
        throw new HarnessError(
            `Ruler calibration is not increasing: x ${first.x} -> beat ${first.beat}, x ${second.x} -> beat ${second.beat}.`
        );
    }
    return { beatsPerPixel, offsetBeats: first.beat - first.x * beatsPerPixel };
}

export function xForBeat(calibration: RulerCalibration, beat: number): number {
    return (beat - calibration.offsetBeats) / calibration.beatsPerPixel;
}

export function beatForX(calibration: RulerCalibration, x: number): number {
    return calibration.offsetBeats + x * calibration.beatsPerPixel;
}

/**
 * A loop drag snaps its start down and its end up to whole beats, so the drag
 * starts inside the first beat and ends inside the last one: half a beat in from
 * each boundary is far enough from the boundary to survive a pixel of error.
 */
export const LOOP_DRAG_INSET_BEATS = 0.5;

export function loopDragXs(
    calibration: RulerCalibration,
    startBeat: number,
    endBeat: number
): { startX: number; endX: number } {
    if (endBeat <= startBeat) {
        throw new HarnessError(`Loop end beat ${endBeat} must be after start beat ${startBeat}.`);
    }
    return {
        startX: xForBeat(calibration, startBeat + LOOP_DRAG_INSET_BEATS),
        endX: xForBeat(calibration, endBeat - LOOP_DRAG_INSET_BEATS),
    };
}

/**
 * Bars to beats when every bar since the first has been 4/4. Three of the four
 * demo templates the runner accepts are constant 4/4; the fourth runs a 6/8
 * section, so its later bar numbers shift and do not convert this way.
 */
export const BEATS_PER_BAR = 4;

export function barToBeat(bar: number): number {
    return (bar - 1) * BEATS_PER_BAR;
}
