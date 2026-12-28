export function pick<T>(items: readonly T[], index: number): T {
    const item = items[index];
    if (item === undefined) {
        throw new Error(`Nebula Drift pattern index ${index} is out of range.`);
    }
    return item;
}
