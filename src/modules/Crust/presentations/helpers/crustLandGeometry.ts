import { crustClearFigures } from './crustPictureLabels';

/** The size the land is laid out for. A shorter screen squeezes it, and a narrower one narrows the scale. */
export const CRUST_LAND_SIZE = { width: 1168, height: 340 };

/** Room at each side of the frequency scale for the level and time marks. */
export const CRUST_LAND_MARGIN = 60;

export const CRUST_LAND_SPAN_MS = 400;

const LOWEST_HZ = 20;
const HIGHEST_HZ = 20_000;
const DECADES = 3;
const ROW_COUNT = 40;
const COLUMN_STEP = 4;
/** How much smaller the last row is drawn than the first. */
const DEPTH = 1.15;
/** How strong the last row's line is. Every line keeps 3:1 in both themes, with room for a darker light screen. */
const FAINTEST_LINE = 0.82;
/** How strong the front row's fill is, low enough that the next row's fill leaves every line at 3:1. */
const STRONGEST_TINT = 0.18;

const nearness = (ms: number): number => 1 / (1 + (DEPTH * ms) / CRUST_LAND_SPAN_MS);

export type CrustLandLayout = {
    width: number;
    height: number;
    /** How the height compares to the one the land is laid out for. */
    scale: number;
    /** The 0 dB line of the front row. */
    front: number;
    vanishingY: number;
    bandTop: number;
    bandBase: number;
};

export function crustLandLayout({ width, height }: { width: number; height: number }): CrustLandLayout {
    const scale = height / CRUST_LAND_SIZE.height;
    const front = 142 * scale;
    const back = 24 * scale;
    const far = nearness(CRUST_LAND_SPAN_MS);
    const vanishingY = (back - front * far) / (1 - far);

    return { width, height, scale, front, vanishingY, bandTop: 234 * scale, bandBase: height - 26 };
}

const scaleWidth = (layout: CrustLandLayout): number => layout.width - 2 * CRUST_LAND_MARGIN;

export const crustLandX = (layout: CrustLandLayout, hz: number): number =>
    CRUST_LAND_MARGIN + (scaleWidth(layout) * Math.log10(hz / LOWEST_HZ)) / DECADES;

export const crustLandFrequency = (layout: CrustLandLayout, x: number): number =>
    LOWEST_HZ * 10 ** (((x - CRUST_LAND_MARGIN) * DECADES) / scaleWidth(layout));

export type CrustPoint = readonly [number, number];

/** Where a level stands: how far across at the front, how many dB down and how long after the hit. */
export function crustLandPoint(layout: CrustLandLayout, x: number, dropDb: number, ms: number): CrustPoint {
    const near = nearness(ms);
    const centre = layout.width / 2;
    const pxPerDb = 12 * layout.scale;

    return [
        centre + (x - centre) * near,
        layout.vanishingY + (layout.front - layout.vanishingY) * near + dropDb * pxPerDb * near,
    ];
}

export type CrustLandRow = { ms: number; near: number; lineStrength: number; tintStrength: number };

/**
 * The rows from the back to the front. They stand evenly on the screen, so the first moments after the hit get the
 * most of them.
 */
export function crustLandRows(): CrustLandRow[] {
    const far = nearness(CRUST_LAND_SPAN_MS);

    return Array.from({ length: ROW_COUNT + 1 }, (_, index) => {
        const depth = (ROW_COUNT - index) / ROW_COUNT;
        const near = 1 - (1 - far) * depth;
        const fade = (1 - depth) ** 0.8;

        return {
            ms: ((1 / near - 1) * CRUST_LAND_SPAN_MS) / DEPTH,
            near,
            lineStrength: FAINTEST_LINE + (1 - FAINTEST_LINE) * fade,
            tintStrength: STRONGEST_TINT * (0.2 + 0.8 * fade),
        };
    });
}

export function crustLandColumns(layout: CrustLandLayout): number[] {
    const count = Math.max(2, Math.floor(scaleWidth(layout) / COLUMN_STEP) + 1);
    const step = scaleWidth(layout) / (count - 1);

    return Array.from({ length: count }, (_, index) => CRUST_LAND_MARGIN + index * step);
}

export const crustLinePath = (points: readonly CrustPoint[]): string =>
    `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`;

/** Each band's stretch of the scale, lowest first, as the x at its two ends. */
export function crustBandSpans(layout: CrustLandLayout, splitsHz: readonly number[]): CrustPoint[] {
    const spans: CrustPoint[] = [];
    let from = crustLandX(layout, LOWEST_HZ);

    for (const hz of [...splitsHz, HIGHEST_HZ]) {
        const to = crustLandX(layout, Math.min(hz, HIGHEST_HZ));
        spans.push([from, to]);
        from = to;
    }
    return spans;
}

type CrustFrequencyMark = { hz: number; x: number; y: number; isSplit: boolean };

/** The frequencies printed under the scale: the splits first, then the round ones, each only where it has room. */
export function crustLandMarks(layout: CrustLandLayout, splitsHz: readonly number[]): CrustFrequencyMark[] {
    const markAt = (hz: number, isSplit: boolean): CrustFrequencyMark => ({
        hz,
        x: crustLandX(layout, hz),
        y: layout.bandBase + 17,
        isSplit,
    });
    const splits = splitsHz.map((hz) => markAt(hz, true));
    // The two ends come first, so that a narrow scale keeps them.
    const round = [LOWEST_HZ, HIGHEST_HZ, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000];

    return crustClearFigures(splits.concat(round.map((hz) => markAt(hz, false))));
}

type BandSpot = { x: number; y: number; room: number };

/** How far a figure at this column and height stands from the nearest band curve. */
function clearance(curves: readonly (readonly number[])[], column: number, y: number, base: number): number {
    const nearby = curves.flatMap((curve) =>
        curve.slice(Math.max(0, column - 6), column + 7).filter((curveY) => curveY < base)
    );

    return Math.min(18, ...nearby.map((curveY) => Math.abs(curveY - y + 4)));
}

/** Where a band's figure has the most room between the curves, near the middle of its part of the scale. */
function bandFigureSpot(
    layout: CrustLandLayout,
    curves: readonly (readonly number[])[],
    columns: readonly number[],
    [from, to]: CrustPoint
): { x: number; y: number } {
    const centre = (from + to) / 2;
    const reach = Math.max(2, (to - from) / 2 - 20);
    const heights = [layout.bandTop + 0.3 * (layout.bandBase - layout.bandTop), layout.bandBase - 14];

    const spots = columns.flatMap((x, column): BandSpot[] => {
        const astray = Math.abs(x - centre);
        if (astray > reach) {
            return [];
        }
        return heights.map((y) => ({ x, y, room: clearance(curves, column, y, layout.bandBase) - astray / 40 }));
    });

    return spots.reduce((best, spot) => (spot.room > best.room ? spot : best), {
        x: centre,
        y: heights[0] ?? layout.bandTop,
        room: Number.NEGATIVE_INFINITY,
    });
}

type CrustBandFigure = { band: number; takeDb: number; x: number; y: number };

type CrustBandFigureSources = {
    layout: CrustLandLayout;
    /** Each band's curve, as its height at every column. */
    curves: readonly (readonly number[])[];
    columnXs: readonly number[];
    splitsHz: readonly number[];
    takesDb: readonly number[];
};

/**
 * Each band's figure, lowest band first. A band with no stretch on the scale has none, nor does one whose figure would
 * run into that of a band taking as much or more.
 */
export function crustBandFigures({
    layout,
    curves,
    columnXs,
    splitsHz,
    takesDb,
}: CrustBandFigureSources): CrustBandFigure[] {
    const spans = crustBandSpans(layout, splitsHz);
    const figures = takesDb.flatMap((takeDb, band): CrustBandFigure[] => {
        const span = spans[band];
        if (span === undefined || span[1] - span[0] < 1) {
            return [];
        }
        const { x, y } = bandFigureSpot(layout, curves, columnXs, span);

        return [{ band, takeDb, x, y }];
    });
    const mostTakenFirst = figures.toSorted((first, second) => first.takeDb - second.takeDb);

    return crustClearFigures(mostTakenFirst).toSorted((first, second) => first.band - second.band);
}
