export type DeterministicPrng = {
    nextFloat: () => number;
    nextInt: (min: number, maxInclusive: number) => number;
    pick: <TItem>(items: readonly TItem[]) => TItem;
    nextBool: (probability?: number) => boolean;
};

export function mulberry32(seed: number): DeterministicPrng {
    if (!Number.isFinite(seed)) {
        throw new TypeError(`PRNG seed must be finite, received ${String(seed)}`);
    }
    let state = seed >>> 0;

    function nextUint32(): number {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return (mixed ^ (mixed >>> 14)) >>> 0;
    }

    function nextFloat(): number {
        return nextUint32() / 4_294_967_296;
    }

    function nextInt(min: number, maxInclusive: number): number {
        if (!Number.isInteger(min) || !Number.isInteger(maxInclusive) || maxInclusive < min) {
            throw new Error(`Invalid integer range [${String(min)}, ${String(maxInclusive)}]`);
        }
        const span = maxInclusive - min + 1;
        return min + Math.floor(nextFloat() * span);
    }

    function pick<TItem>(items: readonly TItem[]): TItem {
        if (items.length === 0) {
            throw new Error('Cannot pick from an empty array');
        }
        const index = nextInt(0, items.length - 1);
        const item = items[index];
        if (item === undefined) {
            throw new Error(`Picked out-of-range index ${String(index)}`);
        }
        return item;
    }

    function nextBool(probability = 0.5): boolean {
        if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
            throw new Error(`Probability must be in [0, 1], received ${String(probability)}`);
        }
        return nextFloat() < probability;
    }

    return { nextFloat, nextInt, pick, nextBool };
}
