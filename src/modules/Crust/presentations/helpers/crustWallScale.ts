/**
 * One ruler of level runs through the right side of the Limiter view: the faders, the wall and the loudness bars
 * all lie on it. It is drawn 850px wide, with -30 dB at 80px and 18px a dB, and stretches between those margins.
 */
export const WALL_WIDTH = 850;
export const WALL_HEIGHT = 380;
export const WALL_MIN_DB = -30;
export const WALL_MAX_DB = 12;
export const WALL_TOP = 14;
export const WALL_ROW_HEIGHT = 4;
export const WALL_ROWS = 63;
export const WALL_BOTTOM = WALL_TOP + WALL_ROWS * WALL_ROW_HEIGHT;

/** The gridlines and their labels, every 6 dB. */
export const WALL_GRID_DB = [-30, -24, -18, -12, -6, 0, 6, 12] as const;

const ZERO_DB_X = 620;
const UNITS_PER_DB = 18;

/** Where a level stands on the drawn ruler, held at its two ends. */
export function wallX(db: number): number {
    const onRuler = Math.min(WALL_MAX_DB, Math.max(WALL_MIN_DB, db));
    return ZERO_DB_X + UNITS_PER_DB * onRuler;
}

export const WALL_PLOT_LEFT = wallX(WALL_MIN_DB);
export const WALL_PLOT_WIDTH = wallX(WALL_MAX_DB) - WALL_PLOT_LEFT;
const PLOT_MARGINS = WALL_WIDTH - WALL_PLOT_WIDTH;

/** The svg that lies across the ruler's part of the screen and stretches with it. Its strokes keep their width. */
export const CRUST_PLOT_BOX = {
    viewBox: `${String(WALL_PLOT_LEFT)} 0 ${String(WALL_PLOT_WIDTH)} ${String(WALL_HEIGHT)}`,
    preserveAspectRatio: 'none',
    'aria-hidden': true,
    className: 'absolute top-0 left-20 h-[380px] w-[calc(100%-94px)] overflow-visible',
} as const;

/** How far along the ruler a level stands, from 0 to 1. */
export function wallShare(db: number): number {
    return (wallX(db) - WALL_PLOT_LEFT) / WALL_PLOT_WIDTH;
}

/** The CSS offset of a level from the left of a box as wide as the wall, shifted by whole pixels. */
export function wallPlace(db: number, shiftPx = 0): string {
    return `calc(${String(WALL_PLOT_LEFT + shiftPx)}px + (100% - ${String(PLOT_MARGINS)}px) * ${String(wallShare(db))})`;
}

/** The CSS length that a stretch of the ruler takes in a box as wide as the wall, plus whole pixels. */
export function wallSpan(fromDb: number, toDb: number, extraPx = 0): string {
    const share = wallShare(toDb) - wallShare(fromDb);
    return `calc((100% - ${String(PLOT_MARGINS)}px) * ${String(share)} + ${String(extraPx)}px)`;
}
