export type ChainSlotKind = 'insert' | 'MIDI effect';

export type LabeledChainItem<TItem extends { readonly name: string }> = {
    readonly item: TItem;
    readonly accessibleName: string;
};

/**
 * Assigns accessible names to items in a track chain, appending the 1-based chain position when
 * more than one item shares the same exact name so controls and announcements distinguish them.
 */
export function labelChainItems<TItem extends { readonly name: string }>(
    items: readonly TItem[],
    slotKind: ChainSlotKind
): LabeledChainItem<TItem>[] {
    const nameCounts = new Map<string, number>();
    for (const item of items) {
        nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
    }

    return items.map((item, index) => {
        const hasDuplicate = (nameCounts.get(item.name) ?? 0) > 1;
        return {
            item,
            accessibleName: hasDuplicate ? `${item.name}, ${slotKind} ${index + 1}` : item.name,
        };
    });
}
