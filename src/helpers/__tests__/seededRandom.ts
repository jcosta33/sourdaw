/**
 * A tiny deterministic pseudo-random generator for reproducible tests (mulberry32).
 * The same seed always yields the same sequence, on every platform, so a failing
 * random walk can be replayed from its seed alone.
 */
export type SeededRandom = {
    /** A float in [0, 1). */
    nextFloat: () => number;
    /** An integer in [min, maxExclusive). */
    nextInt: (min: number, maxExclusive: number) => number;
    /** One element of a non-empty array. */
    pick: <Item>(items: readonly Item[]) => Item;
    /** True with probability `probability`. */
    chance: (probability: number) => boolean;
};

export function createSeededRandom(seed: number): SeededRandom {
    let state = seed >>> 0;
    function nextFloat(): number {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = state;
        mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    }
    function nextInt(min: number, maxExclusive: number): number {
        if (!Number.isInteger(min) || !Number.isInteger(maxExclusive) || maxExclusive <= min) {
            throw new RangeError(`nextInt needs integers with min < maxExclusive, got ${min}, ${maxExclusive}`);
        }
        return min + Math.floor(nextFloat() * (maxExclusive - min));
    }
    function pick<Item>(items: readonly Item[]): Item {
        if (items.length === 0) {
            throw new RangeError('pick needs a non-empty array');
        }
        return items[nextInt(0, items.length)]!;
    }
    function chance(probability: number): boolean {
        return nextFloat() < probability;
    }
    return { nextFloat, nextInt, pick, chance };
}
