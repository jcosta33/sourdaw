import { describe, expect, it, vi } from 'vitest';

import {
    createCrustWallFeed,
    type CrustShownMeters,
    type CrustWallReading,
    deepestRecentReductionDb,
    toWallReading,
} from '../crustWallFeed';

const SILENT: CrustShownMeters = {
    outputDb: -100,
    lufsMomentary: -100,
    lufsShortTerm: -100,
    lufsIntegrated: -100,
    lra: 0,
    truepeakMax: -100,
    truepeakExceeded: false,
};

/** A time within the numbered fifteenth of a second. */
const inRow = (row: number): number => (row * 1000) / 15 + 10;

const reading = (outputDb: number, reductionDb = 0): CrustWallReading => ({ outputDb, reductionDb });

describe('createCrustWallFeed', () => {
    it('keeps the highest of the readings within one row’s time', () => {
        const feed = createCrustWallFeed(SILENT);

        feed.record(SILENT, reading(-6, 4), inRow(3));
        feed.record(SILENT, reading(-3, 0), inRow(3) + 16);
        feed.record(SILENT, reading(-9, 1), inRow(3) + 32);

        // The furthest the output would have reached is -2, not the deepest cut over the highest output.
        expect(feed.rows()).toEqual([{ outputDb: -3, reachDb: -2, reductionDb: 4 }]);
    });

    it('starts a row for each fifteenth of a second, newest first, with none where no reading fell', () => {
        const feed = createCrustWallFeed(SILENT);

        feed.record(SILENT, reading(-12), inRow(1));
        feed.record(SILENT, reading(-6), inRow(3));

        expect(feed.rows().map((row) => row?.outputDb ?? null)).toEqual([-6, null, -12]);
    });

    it('keeps the last 63 rows, 4.2 s, however fast the readings come', () => {
        const feed = createCrustWallFeed(SILENT);

        for (let time = 0; time < 6000; time += 8) {
            feed.record(SILENT, reading(-6), time);
        }

        expect(feed.rows()).toHaveLength(63);
    });

    it('moves on with empty rows and no meters while idle', () => {
        const feed = createCrustWallFeed(SILENT);
        feed.record(SILENT, reading(-6), inRow(1));

        feed.idle(inRow(3));

        expect(feed.rows().map((row) => row?.outputDb ?? null)).toEqual([null, null, -6]);
        expect(feed.meters()).toBeNull();
    });

    it('holds the newest meters, and empties its rows when reset', () => {
        const feed = createCrustWallFeed(SILENT);
        const loud = { ...SILENT, lufsShortTerm: -8 };
        feed.record(loud, reading(-6), inRow(1));
        expect(feed.meters()).toBe(loud);

        feed.reset(SILENT);

        expect(feed.meters()).toBe(SILENT);
        expect(feed.rows()).toEqual([]);
    });

    it('calls a listener after every change until it unsubscribes', () => {
        const feed = createCrustWallFeed(SILENT);
        const listener = vi.fn();
        const unsubscribe = feed.subscribe(listener);

        feed.record(SILENT, reading(-6), inRow(1));
        feed.reset(SILENT);
        unsubscribe();
        feed.record(SILENT, reading(-6), inRow(2));

        expect(listener).toHaveBeenCalledTimes(2);
    });
});

describe('toWallReading', () => {
    it('draws the engine’s output, with the reduction as a positive cut', () => {
        const drawn = toWallReading({ outputDb: -1, grDb: -4 }, { unityGain: false, gain: 6 });

        expect(drawn).toEqual({ outputDb: -1, reductionDb: 4 });
    });

    it('adds the push back while A=B takes it out of the measured output', () => {
        const drawn = toWallReading({ outputDb: -7, grDb: 0 }, { unityGain: true, gain: 6 });

        expect(drawn.outputDb).toBe(-1);
    });
});

describe('deepestRecentReductionDb', () => {
    it('takes the deepest cut of the newest second, and nothing older', () => {
        const row = (reductionDb: number) => ({ outputDb: -6, reachDb: -6, reductionDb });
        const rows = [row(1), null, row(3), ...Array.from({ length: 12 }, () => row(0)), row(9)];

        expect(deepestRecentReductionDb(rows)).toBe(3);
    });

    it('is nothing with no rows', () => {
        expect(deepestRecentReductionDb([])).toBe(0);
    });
});
