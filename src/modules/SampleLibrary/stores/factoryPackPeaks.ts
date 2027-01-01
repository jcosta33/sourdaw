/** The row peaks of every sample in one render of the factory pack. */
export type FactoryPackPeaks = ReadonlyMap<string, number[] | undefined>;

let held: Promise<FactoryPackPeaks> | undefined;
let drops = 0;

export function readFactoryPackPeaks(): Promise<FactoryPackPeaks> | undefined {
    return held;
}

export function holdFactoryPackPeaks(render: Promise<FactoryPackPeaks>): void {
    held = render;
}

export function dropFactoryPackPeaks(): void {
    held = undefined;
    drops += 1;
}

/** Tells a render that finishes late whether the pack was dropped while it ran. */
export function countFactoryPackDrops(): number {
    return drops;
}
