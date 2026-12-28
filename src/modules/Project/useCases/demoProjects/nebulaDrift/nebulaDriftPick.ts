export function pick<TItem>(items: readonly TItem[], index: number): TItem {
    const item = items[index];
    if (item === undefined) {
        throw new Error(`Nebula Drift pattern index ${index} is out of range.`);
    }
    return item;
}
