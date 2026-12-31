import { WALL_ROWS } from './crustWallScale';

/** The time one row of the wall stands for, so that 63 rows are the last 4.2 s at any reading rate. */
export const WALL_ROW_MS = 1000 / 15;
const ROWS_A_SECOND = 15;

/** What one meter reading says about the level, in dB. The reduction is positive. */
export type CrustWallReading = { outputDb: number; reductionDb: number };

/** The highest of one row's time: how far the output got, how far it would have got, and the cut. */
export type CrustWallRow = { outputDb: number; reachDb: number; reductionDb: number };

/** The figures the view shows beside the wall. */
export type CrustShownMeters = {
    outputDb: number;
    lufsMomentary: number;
    lufsShortTerm: number;
    lufsIntegrated: number;
    lra: number;
    truepeakMax: number;
    truepeakExceeded: boolean;
};

export type CrustWallFeed = {
    /** Newest first. A time in which no reading fell has no row. */
    rows: () => readonly (CrustWallRow | null)[];
    /** Null while there is no reading to show. */
    meters: () => CrustShownMeters | null;
    /** Calls the listener after every change. */
    subscribe: (listener: () => void) => () => void;
    record: (meters: CrustShownMeters, reading: CrustWallReading, atMs: number) => void;
    /** Moves the rows on to a time with nothing metered in it. */
    idle: (atMs: number) => void;
    /** Empties the rows, as for another device. */
    reset: (meters: CrustShownMeters) => void;
};

function heldRow(held: CrustWallRow | null, reading: CrustWallReading): CrustWallRow {
    const reachDb = reading.outputDb + reading.reductionDb;
    if (held === null) {
        return { outputDb: reading.outputDb, reachDb, reductionDb: reading.reductionDb };
    }
    return {
        outputDb: Math.max(held.outputDb, reading.outputDb),
        reachDb: Math.max(held.reachDb, reachDb),
        reductionDb: Math.max(held.reductionDb, reading.reductionDb),
    };
}

/** The meter readings of one device over the last few seconds, kept apart from what draws them. */
export function createCrustWallFeed(initialMeters: CrustShownMeters): CrustWallFeed {
    const listeners = new Set<() => void>();
    let meters: CrustShownMeters | null = initialMeters;
    let rows: (CrustWallRow | null)[] = [];
    let newestRowAt: number | null = null;

    function tellListeners(): void {
        for (const listener of listeners) {
            listener();
        }
    }

    function startRows(rowAt: number): void {
        const passed = newestRowAt === null ? 1 : rowAt - newestRowAt;
        if (passed <= 0) {
            return;
        }
        const started = Array.from({ length: Math.min(passed, WALL_ROWS) }, () => null);
        rows = [...started, ...rows].slice(0, WALL_ROWS);
        newestRowAt = rowAt;
    }

    return {
        rows: () => rows,
        meters: () => meters,
        subscribe(listener) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        record(nextMeters, reading, atMs) {
            meters = nextMeters;
            startRows(Math.floor(atMs / WALL_ROW_MS));
            rows[0] = heldRow(rows[0] ?? null, reading);
            tellListeners();
        },
        idle(atMs) {
            meters = null;
            startRows(Math.floor(atMs / WALL_ROW_MS));
            tellListeners();
        },
        reset(nextMeters) {
            meters = nextMeters;
            rows = [];
            newestRowAt = null;
            tellListeners();
        },
    };
}

/**
 * The level a row draws for a reading. With A=B on the engine measures after taking the push out again, so it
 * goes back in, or the rows would stop short of the ceiling.
 */
export function toWallReading(
    meters: { outputDb: number; grDb: number },
    patch: { unityGain: boolean; gain: number }
): CrustWallReading {
    const pushDb = patch.unityGain ? patch.gain : 0;
    return { outputDb: meters.outputDb + pushDb, reductionDb: Math.abs(meters.grDb) };
}

/** The deepest cut within the last second. */
export function deepestRecentReductionDb(rows: readonly (CrustWallRow | null)[]): number {
    const recent = rows.slice(0, ROWS_A_SECOND);
    return recent.reduce((deepest, row) => Math.max(deepest, row?.reductionDb ?? 0), 0);
}
