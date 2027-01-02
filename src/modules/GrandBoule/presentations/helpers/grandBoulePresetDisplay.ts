export type GrandBoulePresetEntry = { id: string; name: string; description: string };

export function grandBoulePresetDisplayName(
    presets: readonly { id: string; name: string }[],
    matchingPresetId: string | null
): string {
    if (matchingPresetId === null) {
        return 'Custom';
    }
    const matched = presets.find((preset) => preset.id === matchingPresetId);
    if (matched) {
        return matched.name;
    }
    return 'Custom';
}

export function getSteppedGrandBoulePresetId(
    presets: readonly { id: string }[],
    matchingPresetId: string | null,
    offset: -1 | 1
): string | undefined {
    if (presets.length === 0) {
        return undefined;
    }
    if (matchingPresetId !== null) {
        const index = presets.findIndex((preset) => preset.id === matchingPresetId);
        if (index !== -1) {
            return presets[(index + offset + presets.length) % presets.length]?.id;
        }
    }
    if (offset === 1) {
        return presets[0]?.id;
    }
    return presets[presets.length - 1]?.id;
}
