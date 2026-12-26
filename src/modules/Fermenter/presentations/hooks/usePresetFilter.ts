/**
 * The preset list's search, category and tag, and the one rule for which presets they leave and in what
 * order. The list shows that result and the preset slot's keys step through it.
 */
import { useState } from 'react';

// Consumer-local shape (AGENTS.md §95 — model isolation). Only the fields the list and stepping read.
export type SoundPreset = {
    id: string;
    name: string;
    category: string;
    tags?: string[];
};

type UserPatch = { id: string; name: string };

/** The list's category tabs, in order. Results are ordered by the categories in this order. */
export const CATEGORY_TABS = [
    { id: 'all', label: 'All' },
    { id: 'user', label: 'My Patches' },
    { id: 'synth', label: 'Synth' },
    { id: 'bass', label: 'Bass' },
    { id: 'lead', label: 'Lead' },
    { id: 'pad', label: 'Pad' },
    { id: 'keys', label: 'Keys' },
    { id: 'strings', label: 'Strings' },
    { id: 'drums', label: 'Drums' },
    { id: 'fx', label: 'FX' },
];

/** A category without a tab stands after all that have one. */
function categoryRank(categoryId: string): number {
    const rank = CATEGORY_TABS.findIndex((tab) => tab.id === categoryId);
    return rank < 0 ? CATEGORY_TABS.length : rank;
}

/** By name between two categories without a tab, so that each one's presets stay together. */
function byCategory(first: SoundPreset, second: SoundPreset): number {
    return (
        categoryRank(first.category) - categoryRank(second.category) || first.category.localeCompare(second.category)
    );
}

type PresetFilterState = {
    search: string;
    category: string;
    selectedTag: string | null;
};

export type PresetFilter = PresetFilterState & {
    /** The tag last pressed in this category, chosen or since taken off. The list keeps offering it. */
    pressedTag: string | null;
    setSearch: (search: string) => void;
    /** Also drops the selected tag, which the new category may not have. */
    chooseCategory: (category: string) => void;
    toggleTag: (tag: string) => void;
};

export function filterPresets(
    presets: SoundPreset[],
    userPatches: UserPatch[],
    { search, category, selectedTag }: PresetFilterState
): Required<SoundPreset>[] {
    let filtered: Required<SoundPreset>[];

    if (category === 'user') {
        filtered = userPatches.map((p) => ({ id: p.id, name: p.name, category: 'user', tags: [] }));
    } else {
        filtered = presets.map((p) => ({
            id: p.id,
            name: p.name.replace('Fermenter — ', ''),
            category: p.category,
            tags: p.tags || [],
        }));
    }

    if (category !== 'all' && category !== 'user') {
        filtered = filtered.filter((p) => p.category === category);
    }

    if (search) {
        const q = search.toLowerCase();
        filtered = filtered.filter(
            (p) => p.name.toLowerCase().includes(q) || p.tags.some((t) => t.toLowerCase().includes(q))
        );
    }

    if (selectedTag) {
        filtered = filtered.filter((p) => p.tags.includes(selectedTag));
    }

    return filtered.toSorted(byCategory);
}

type UsePresetFilterInput = {
    presets: SoundPreset[];
    userPatches: UserPatch[];
    currentPresetId: string | null;
    onStepPreset: (presetId: string) => void;
};

type UsePresetFilterResult = {
    filter: PresetFilter;
    /** False when nothing matches. */
    canStep: boolean;
    /** Steps from the current preset, wrapping; from outside the result it starts at the matching end. */
    stepPreset: (direction: -1 | 1) => void;
};

export function usePresetFilter({
    presets,
    userPatches,
    currentPresetId,
    onStepPreset,
}: UsePresetFilterInput): UsePresetFilterResult {
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');
    const [selectedTag, setSelectedTag] = useState<string | null>(null);
    const [pressedTag, setPressedTag] = useState<string | null>(null);
    const filtered = filterPresets(presets, userPatches, { search, category, selectedTag });

    function chooseCategory(next: string): void {
        if (next !== category) {
            setPressedTag(null);
        }
        setCategory(next);
        setSelectedTag(null);
    }

    function toggleTag(tag: string): void {
        setPressedTag(tag);
        setSelectedTag(selectedTag === tag ? null : tag);
    }

    function stepPreset(direction: -1 | 1): void {
        const currentIndex = filtered.findIndex((preset) => preset.id === currentPresetId);
        let nextIndex: number;
        if (currentIndex < 0) {
            nextIndex = direction === 1 ? 0 : filtered.length - 1;
        } else {
            nextIndex = (currentIndex + direction + filtered.length) % filtered.length;
        }
        const nextPreset = filtered[nextIndex];
        if (nextPreset) {
            onStepPreset(nextPreset.id);
        }
    }

    return {
        filter: { search, category, selectedTag, pressedTag, setSearch, chooseCategory, toggleTag },
        canStep: filtered.length > 0,
        stepPreset,
    };
}
