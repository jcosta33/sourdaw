import { type ReactElement, useState } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Grid, Row, Stack } from '#/components/layout';

import { GLUTEN_PRESETS } from '../../useCases/glutenPresets';

import { ControlCard } from './GlutenPanelParts';
import { CATEGORIES, describePreset } from './glutenPanelModel';

import type { GlutenPanelModel } from './useGlutenPanel';

function GlutenPresetFilters({
    search,
    category,
    count,
    onSearch,
    onCategory,
}: {
    search: string;
    category: string;
    count: number;
    onSearch: (value: string) => void;
    onCategory: (value: string) => void;
}): ReactElement {
    return (
        <>
            <Row wrap gap={2}>
                <DawSearchInput
                    value={search}
                    onChange={onSearch}
                    placeholder="Search presets"
                    aria-label="Search Gluten presets"
                    className="w-auto flex-1"
                />
                <DawPluginLed tone="lavender">{count} ready</DawPluginLed>
            </Row>
            <Row role="group" aria-label="Preset categories" wrap gap={1.5}>
                {CATEGORIES.map((entry) => (
                    <DawPluginChip
                        key={entry}
                        active={category === entry}
                        tone="lavender"
                        size="sm"
                        onClick={() => onCategory(entry)}
                    >
                        {entry === 'all' ? 'All' : entry}
                    </DawPluginChip>
                ))}
            </Row>
        </>
    );
}

function GlutenPresetResults({
    panel,
    presets,
}: {
    panel: GlutenPanelModel;
    presets: typeof GLUTEN_PRESETS;
}): ReactElement {
    const { patch } = panel;

    if (presets.length === 0) {
        return <p className="text-compact text-muted-foreground">No presets match your search.</p>;
    }

    return (
        <Grid gap={2} className="@[32rem]:grid-cols-2 @[48rem]:grid-cols-3 @[64rem]:grid-cols-4">
            {presets.map((preset) => {
                const active = preset.patch.name === patch.name;
                return (
                    <Stack
                        key={preset.id}
                        as="button"
                        type="button"
                        align="start"
                        gap={0.5}
                        aria-pressed={active}
                        className={
                            active
                                ? 'gluten-window min-w-0 border-[var(--color-accent-lavender)]/60 px-3 py-2 text-left'
                                : 'gluten-window min-w-0 px-3 py-2 text-left hover:border-border-active'
                        }
                        onClick={() => panel.selectPreset(preset.id)}
                    >
                        <Row justify="between" align="baseline" wrap gap={1} className="w-full">
                            <span className="min-w-0 wrap-anywhere text-compact font-medium text-foreground">
                                {preset.name}
                            </span>
                            <span className="text-micro uppercase tracking-wide text-muted-foreground">
                                {preset.category}
                            </span>
                        </Row>
                        <span className="wrap-anywhere text-dense text-muted-foreground">
                            {describePreset(preset.patch)}
                        </span>
                    </Stack>
                );
            })}
        </Grid>
    );
}

export function GlutenPresetsSection({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');
    const searchTerm = search.trim().toLowerCase();
    const filteredPresets = GLUTEN_PRESETS.filter((preset) => {
        const matchesCategory = category === 'all' || preset.category === category;
        const matchesSearch =
            searchTerm.length === 0 || `${preset.name} ${preset.category}`.toLowerCase().includes(searchTerm);
        return matchesCategory && matchesSearch;
    });

    return (
        <ControlCard title="Factory presets">
            <GlutenPresetFilters
                search={search}
                category={category}
                count={filteredPresets.length}
                onSearch={setSearch}
                onCategory={setCategory}
            />
            <GlutenPresetResults panel={panel} presets={filteredPresets} />
        </ControlCard>
    );
}
