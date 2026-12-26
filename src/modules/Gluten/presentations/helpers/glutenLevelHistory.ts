/** The level history's scale and paths, in its SVG's units. Time runs left to right and the right edge is now. */

export const HISTORY_WIDTH = 834;
export const HISTORY_HEIGHT = 200;
export const HISTORY_WINDOW_MS = 4000;

/** Readings closer together than this share one point, which keeps the loudest of them. */
const BIN_MS = 16;
/** Readings further apart than this are not joined: nothing was read in between. */
const GAP_MS = 100;
/** Every point that can be on screen, with room for the ones just leaving it. */
const CAPACITY = Math.ceil((HISTORY_WINDOW_MS + GAP_MS) / BIN_MS) + 2;

/** The mirrored levels' middle line, and how far either side of it they can reach. */
const LEVEL_MIDDLE = 69;
const LEVEL_HALF_MAX = 69;
/** Gain reduction hangs from here. */
const REDUCTION_TOP = 139;

/** Below these a reading would not show: the level's shape is under a tenth of a unit, the reduction under half. */
const AUDIBLE_DB = -72;
const AUDIBLE_REDUCTION_DB = 0.05;

/** `grDb` is the engine's reading, zero or below. */
export type LevelReading = { inputDb: number; outputDb: number; grDb: number };

export type LevelHistoryPaths = { before: string; after: string; reductionFill: string; reductionLine: string };

export function levelHalfHeight(levelDb: number): number {
    return Math.min(LEVEL_HALF_MAX, 62 * 10 ** (levelDb / 26));
}

export function reductionY(grDb: number): number {
    return REDUCTION_TOP + 60 * (1 - Math.exp(-Math.max(0, -grDb) / 10));
}

export function isAudibleReading({ inputDb, outputDb, grDb }: LevelReading): boolean {
    return inputDb > AUDIBLE_DB || outputDb > AUDIBLE_DB || -grDb > AUDIBLE_REDUCTION_DB;
}

function historyX(timeMs: number, nowMs: number): number {
    return HISTORY_WIDTH * (1 - (nowMs - timeMs) / HISTORY_WINDOW_MS);
}

/** One unbroken stretch of signal, built up point by point from the oldest. */
type Stretch = { top: [string, string]; bottom: [string, string]; reduction: string; startX: string };

function levelPoint(x: string, levelDb: number): { top: string; bottom: string } {
    const half = levelHalfHeight(levelDb);
    return { top: `${x} ${(LEVEL_MIDDLE - half).toFixed(1)}`, bottom: `${x} ${(LEVEL_MIDDLE + half).toFixed(1)}` };
}

function startStretch(x: string, reading: LevelReading): Stretch {
    const before = levelPoint(x, reading.inputDb);
    const after = levelPoint(x, reading.outputDb);
    return {
        top: [before.top, after.top],
        bottom: [before.bottom, after.bottom],
        reduction: `${x} ${reductionY(reading.grDb).toFixed(1)}`,
        startX: x,
    };
}

function extendStretch(stretch: Stretch, x: string, reading: LevelReading): void {
    const before = levelPoint(x, reading.inputDb);
    const after = levelPoint(x, reading.outputDb);
    stretch.top[0] += `L${before.top}`;
    stretch.top[1] += `L${after.top}`;
    // The lower edge is walked back from the newest point, so each new one goes in front.
    stretch.bottom[0] = `${before.bottom}L${stretch.bottom[0]}`;
    stretch.bottom[1] = `${after.bottom}L${stretch.bottom[1]}`;
    stretch.reduction += `L${x} ${reductionY(reading.grDb).toFixed(1)}`;
}

/** Adds a point to the open stretch, or opens one with it. */
function addPoint(stretch: Stretch | null, x: string, reading: LevelReading): Stretch {
    if (stretch === null) {
        return startStretch(x, reading);
    }
    extendStretch(stretch, x, reading);
    return stretch;
}

function closeStretch(paths: LevelHistoryPaths, stretch: Stretch, endX: string): void {
    paths.before += `M${stretch.top[0]}L${stretch.bottom[0]}Z`;
    paths.after += `M${stretch.top[1]}L${stretch.bottom[1]}Z`;
    paths.reductionFill += `M${stretch.startX} ${REDUCTION_TOP}L${stretch.reduction}L${endX} ${REDUCTION_TOP}Z`;
    paths.reductionLine += `M${stretch.reduction}`;
}

/**
 * The last readings by the time they arrived, in one ring of a fixed size. A point's place depends on its
 * time and not on how many readings came, so the picture runs equally fast on every screen.
 */
export function createLevelHistory(): {
    push: (timeMs: number, reading: LevelReading) => void;
    paths: (nowMs: number) => LevelHistoryPaths;
    isShowing: (nowMs: number) => boolean;
} {
    const bins = new Float64Array(CAPACITY);
    const inputs = new Float64Array(CAPACITY);
    const outputs = new Float64Array(CAPACITY);
    const reductions = new Float64Array(CAPACITY);
    let next = 0;
    let count = 0;
    let lastAudibleMs = Number.NEGATIVE_INFINITY;

    function push(timeMs: number, reading: LevelReading): void {
        if (isAudibleReading(reading)) {
            lastAudibleMs = timeMs;
        }

        const bin = Math.floor(timeMs / BIN_MS);
        const newest = (next + CAPACITY - 1) % CAPACITY;
        if (count > 0 && bins[newest] === bin) {
            inputs[newest] = Math.max(inputs[newest] ?? 0, reading.inputDb);
            outputs[newest] = Math.max(outputs[newest] ?? 0, reading.outputDb);
            reductions[newest] = Math.min(reductions[newest] ?? 0, reading.grDb);
            return;
        }

        bins[next] = bin;
        inputs[next] = reading.inputDb;
        outputs[next] = reading.outputDb;
        reductions[next] = reading.grDb;
        next = (next + 1) % CAPACITY;
        count = Math.min(CAPACITY, count + 1);
    }

    function paths(nowMs: number): LevelHistoryPaths {
        const built: LevelHistoryPaths = { before: '', after: '', reductionFill: '', reductionLine: '' };
        let stretch: Stretch | null = null;
        let lastMs = 0;
        let last: LevelReading | null = null;

        /** Ends the open stretch, holding its last reading up to `endMs`. */
        function end(endMs: number): void {
            if (stretch === null || last === null) {
                return;
            }
            const x = historyX(endMs, nowMs).toFixed(1);
            extendStretch(stretch, x, last);
            closeStretch(built, stretch, x);
            stretch = null;
        }

        for (let age = count; age > 0; age -= 1) {
            const index = (next + CAPACITY - age) % CAPACITY;
            const timeMs = (bins[index] ?? 0) * BIN_MS;
            if (timeMs < nowMs - HISTORY_WINDOW_MS - GAP_MS) {
                continue;
            }
            const reading = {
                inputDb: inputs[index] ?? 0,
                outputDb: outputs[index] ?? 0,
                grDb: reductions[index] ?? 0,
            };
            const isJoined = timeMs - lastMs <= GAP_MS;

            if (!isJoined) {
                end(lastMs + BIN_MS);
            }
            if (!isAudibleReading(reading)) {
                end(timeMs);
                continue;
            }

            stretch = addPoint(stretch, historyX(timeMs, nowMs).toFixed(1), reading);
            lastMs = timeMs;
            last = reading;
        }

        // A stretch still being read reaches the present.
        end(nowMs - lastMs <= GAP_MS ? nowMs : lastMs + BIN_MS);
        return built;
    }

    /** Whether any signal is still on screen. */
    function isShowing(nowMs: number): boolean {
        return nowMs - lastAudibleMs <= HISTORY_WINDOW_MS + GAP_MS;
    }

    return { push, paths, isShowing };
}
