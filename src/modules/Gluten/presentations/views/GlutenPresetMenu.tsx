import { type ReactElement, useState } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';

import { GLUTEN_PRESETS } from '../../useCases/glutenPresets';
import { selectGlutenFactoryPreset } from '../../useCases/selectGlutenFactoryPreset';
import { ControlCard } from '../components/ControlCard';
import { describePreset } from '../helpers/formatGlutenValue';

const CATEGORIES = ['all', ...new Set(GLUTEN_PRESETS.map((preset) => preset.category))];

/** The Presets key and the factory list it opens. The search and category outlast the list being closed. */
export const GlutenPresetMenu = ({ deviceId, presetName }: { deviceId: string; presetName: string }): ReactElement => {
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');

    const searchTerm = search.trim().toLowerCase();
    const filteredPresets = GLUTEN_PRESETS.filter((preset) => {
        const matchesCategory = category === 'all' ? true : preset.category === category;
        const matchesSearch =
            searchTerm.length === 0 ? true : `${preset.name} ${preset.category}`.toLowerCase().includes(searchTerm);
        return matchesCategory && matchesSearch;
    });

    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button type="button" size="panel">
                    Presets
                </Button>
            </PopoverTrigger>
            <PopoverContent aria-label="Gluten presets" align="start" className="w-[40rem]">
                <div className="@container">
                    <ControlCard title="Factory presets">
                        <Row wrap gap={2}>
                            <DawSearchInput
                                value={search}
                                onChange={setSearch}
                                placeholder="Search presets"
                                aria-label="Search Gluten presets"
                                className="w-auto flex-1"
                            />
                            <DawPluginLed tone="lavender">{filteredPresets.length} ready</DawPluginLed>
                        </Row>
                        <Row role="group" aria-label="Preset categories" wrap gap={1.5}>
                            {CATEGORIES.map((entry) => (
                                <DawPluginChip
                                    key={entry}
                                    active={category === entry}
                                    tone="lavender"
                                    size="sm"
                                    onClick={() => setCategory(entry)}
                                >
                                    {entry === 'all' ? 'All' : entry}
                                </DawPluginChip>
                            ))}
                        </Row>
                        {filteredPresets.length > 0 ? (
                            <Grid gap={2} className="@[32rem]:grid-cols-2 @[48rem]:grid-cols-3 @[64rem]:grid-cols-4">
                                {filteredPresets.map((preset) => {
                                    const active = preset.patch.name === presetName;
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
                                            onClick={() => {
                                                void selectGlutenFactoryPreset(deviceId, preset.id);
                                            }}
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
                        ) : (
                            <p className="text-compact text-muted-foreground">No presets match your search.</p>
                        )}
                    </ControlCard>
                </div>
            </PopoverContent>
        </Popover>
    );
};
