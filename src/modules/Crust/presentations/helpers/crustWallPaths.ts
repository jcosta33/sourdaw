import { type CrustWallRow } from './crustWallFeed';
import { WALL_BOTTOM, WALL_GRID_DB, WALL_MIN_DB, WALL_ROW_HEIGHT, WALL_TOP, wallX } from './crustWallScale';

/** A cut smaller than this is not drawn past the row's end. */
export const WALL_CUT_MIN_DB = 0.3;
/** Keeps a cut of exactly the least size drawn, whatever its two levels round to. */
const ROUNDING_DB = 1e-6;
/** A row is drawn a unit short of its pitch, so rows stay apart. */
const MARK_HEIGHT = WALL_ROW_HEIGHT - 1;

/** The loudness bars' first centre line, and the step to the next. */
export const LOUDNESS_FIRST_Y = WALL_BOTTOM + 38;
export const LOUDNESS_STEP = 20;

export type CrustWallPaths = {
    /** The output level of each row, filled from the left end. */
    body: string;
    /** A line at each row's end, stroked. */
    cap: string;
    /** What was shaved off, from the output to where it would have reached. */
    cut: string;
};

const unit = (value: number): string => String(Number(value.toFixed(1)));

function bar(fromX: number, toX: number, y: number): string {
    return `M${unit(fromX)} ${String(y)}H${unit(toX)}v${String(MARK_HEIGHT)}H${unit(fromX)}Z`;
}

export function wallPaths(rows: readonly (CrustWallRow | null)[]): CrustWallPaths {
    const paths = { body: '', cap: '', cut: '' };

    for (const [index, row] of rows.entries()) {
        if (row === null) {
            continue;
        }
        const y = WALL_TOP + index * WALL_ROW_HEIGHT;
        const end = wallX(row.outputDb);

        if (row.outputDb > WALL_MIN_DB) {
            paths.body += bar(wallX(WALL_MIN_DB), end, y);
            paths.cap += `M${unit(end - 1)} ${String(y)}v${String(MARK_HEIGHT)}`;
        }

        const isCut = row.reachDb - row.outputDb >= WALL_CUT_MIN_DB - ROUNDING_DB;
        if (isCut && wallX(row.reachDb) > end + 1) {
            paths.cut += bar(end + 1, wallX(row.reachDb), y);
        }
    }

    return paths;
}

export const WALL_GRID_PATH = WALL_GRID_DB.map(
    (db) => `M${unit(wallX(db) + 0.5)} ${String(WALL_TOP)}V${String(WALL_BOTTOM)}`
).join('');

/** The ceiling, from the top edge of the screen to the last row. */
export function ceilingPath(ceilingDb: number): string {
    return `M${unit(wallX(ceilingDb))} 0V${String(WALL_BOTTOM)}`;
}

/** The target, across all three loudness bars. */
export function targetPath(targetLufs: number): string {
    const x = unit(wallX(targetLufs));
    return `M${x} ${String(LOUDNESS_FIRST_Y - 9)}V${String(LOUDNESS_FIRST_Y + 2 * LOUDNESS_STEP + 9)}`;
}

/** One loudness bar, split where it passes the target. A level off the ruler's left end draws nothing. */
export function loudnessPaths(lufs: number, targetLufs: number | null, y: number): { under: string; over: string } {
    if (lufs <= WALL_MIN_DB) {
        return { under: '', over: '' };
    }
    const underEnd = targetLufs === null ? lufs : Math.min(lufs, targetLufs);
    const under = `M${unit(wallX(WALL_MIN_DB))} ${String(y)}H${unit(wallX(underEnd))}`;
    if (targetLufs === null || lufs <= targetLufs) {
        return { under, over: '' };
    }
    return { under, over: `M${unit(wallX(targetLufs))} ${String(y)}H${unit(wallX(lufs))}` };
}
