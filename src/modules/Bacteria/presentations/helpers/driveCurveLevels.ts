import { BACTERIA_DRIVE_CURVE_SPAN, type BacteriaBand } from '../../models/BacteriaPatch';

import { DRIVE_CURVE_STEPS, DRIVE_CURVE_TABLE_SIZE } from './bacteriaEngineConstants';
import { clampTo, type PicturePoint } from './picturePath';

export const DRIVE_CURVE_START: PicturePoint = { x: -1, y: -1 };
export const DRIVE_CURVE_END: PicturePoint = { x: 1, y: 1 };

const pointOnDriveCurve = (band: BacteriaBand, t: number): PicturePoint => {
    const rest = 1 - t;
    const start = rest * rest * rest;
    const first = 3 * rest * rest * t;
    const second = 3 * rest * t * t;
    const end = t * t * t;
    const from = DRIVE_CURVE_START;
    const to = DRIVE_CURVE_END;

    return {
        x: start * from.x + first * band.driveCurveX1 + second * band.driveCurveX2 + end * to.x,
        y: start * from.y + first * band.driveCurveY1 + second * band.driveCurveY2 + end * to.y,
    };
};

/** The curve's height at evenly spaced widths, walked the way the engine fills its table. */
const driveCurveTable = (band: BacteriaBand): number[] => {
    const table: number[] = [];
    let step = 0;
    let previous = DRIVE_CURVE_START;
    let next = DRIVE_CURVE_START;

    for (let index = 0; index < DRIVE_CURVE_TABLE_SIZE; index++) {
        const x = -1 + (2 * index) / (DRIVE_CURVE_TABLE_SIZE - 1);
        while (next.x < x && step < DRIVE_CURVE_STEPS) {
            step++;
            previous = next;
            next = pointOnDriveCurve(band, step / DRIVE_CURVE_STEPS);
        }

        const width = next.x - previous.x;
        if (width > 0) {
            table.push(previous.y + ((x - previous.x) / width) * (next.y - previous.y));
        } else {
            table.push(next.y);
        }
    }

    // The engine pins the last entry to the curve's end.
    table[DRIVE_CURVE_TABLE_SIZE - 1] = DRIVE_CURVE_END.y;
    return table;
};

/** What a band's drawn curve makes of the level after Drive, with the curve's level at silence taken off. */
export const drawnCurveShaper = (band: BacteriaBand): ((driven: number) => number) => {
    const table = driveCurveTable(band);

    const levelAt = (driven: number): number => {
        const x = clampTo(driven / BACTERIA_DRIVE_CURVE_SPAN, -1, 1);
        const position = (x + 1) * 0.5 * (DRIVE_CURVE_TABLE_SIZE - 1);
        const lower = Math.min(Math.floor(position), DRIVE_CURVE_TABLE_SIZE - 2);
        const fraction = position - lower;
        return (table[lower] ?? 0) * (1 - fraction) + (table[lower + 1] ?? 0) * fraction;
    };
    const silence = levelAt(0);

    return (driven) => levelAt(driven) - silence;
};
