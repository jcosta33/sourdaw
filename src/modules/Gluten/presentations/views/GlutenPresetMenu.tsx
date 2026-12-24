import { type ReactElement, useState } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { HOVER_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { cn } from '#/utils/Styles/cn';

import { GLUTEN_PRESETS } from '../../useCases/glutenPresets';
import { selectGlutenFactoryPreset } from '../../useCases/selectGlutenFactoryPreset';
import { describePreset } from '../helpers/formatGlutenValue';

const CATEGORIES = ['all', ...new Set(GLUTEN_PRESETS.map((preset) => preset.category))];

/**
 * Scrolls the list, and nothing around it, to the current preset. It waits a frame because the popover has no
 * height limit until it has been placed, and it measures in layout pixels, which the opening zoom leaves alone.
 */
function revealCurrentPreset(row: HTMLButtonElement | null): void {
    if (!row) {
        return;
    }
    requestAnimationFrame(() => {
        const list = row.parentElement;
        if (!list) {
            return;
        }
        const rowBottom = row.offsetTop + row.offsetHeight;
        if (row.offsetTop < list.scrollTop) {
            list.scrollTop = row.offsetTop;
            return;
        }
        if (rowBottom > list.scrollTop + list.clientHeight) {
            list.scrollTop = rowBottom - list.clientHeight;
        }
    });
}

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
            {/* The list scrolls inside, so the popover itself never does. */}
            <PopoverContent
                aria-label="Gluten presets"
                align="start"
                className="flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[26rem] flex-col gap-2 overflow-hidden"
                onEscapeKeyDown={(event) => {
                    // A search field with text takes this Escape to clear itself; the list stays. A held key's
                    // repeats do nothing more, so one press never also closes the list.
                    const clearsSearch = event.target instanceof HTMLInputElement && event.target.value !== '';
                    if (clearsSearch || event.repeat) {
                        event.preventDefault();
                    }
                }}
            >
                <Row align="center" gap={2}>
                    <DawSearchInput
                        value={search}
                        onChange={setSearch}
                        placeholder="Search presets"
                        aria-label="Search Gluten presets"
                        className="flex-1"
                    />
                    <span className="shrink-0 text-compact text-muted-foreground">
                        {filteredPresets.length} {filteredPresets.length === 1 ? 'preset' : 'presets'}
                    </span>
                </Row>
                <DawKeySlot size="panel" role="group" aria-label="Preset categories">
                    {CATEGORIES.map((entry) => (
                        <Button
                            key={entry}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            aria-pressed={category === entry}
                            onClick={() => setCategory(entry)}
                        >
                            <span className="capitalize">{entry === 'all' ? 'All' : entry}</span>
                        </Button>
                    ))}
                </DawKeySlot>
                {filteredPresets.length > 0 ? (
                    <div
                        role="group"
                        aria-label="Factory presets"
                        className="relative grid min-h-0 grid-cols-[minmax(0,1fr)_auto_auto] content-start gap-x-3 overflow-y-auto"
                    >
                        {filteredPresets.map((preset) => {
                            const current = preset.patch.name === presetName;
                            const nameTone = current ? 'text-text-primary' : 'text-text-secondary';
                            // The shared row look gives a chosen row no hover; this list's current row keeps it.
                            const currentHover = current ? HOVER_ROW_CLASS_NAME : undefined;

                            return (
                                <Button
                                    key={preset.id}
                                    ref={current ? revealCurrentPreset : undefined}
                                    type="button"
                                    variant="row"
                                    size="sm"
                                    aria-pressed={current}
                                    className={cn('col-span-3 grid grid-cols-subgrid gap-x-3', currentHover)}
                                    onClick={() => {
                                        void selectGlutenFactoryPreset(deviceId, preset.id);
                                    }}
                                >
                                    <span className={cn('truncate', nameTone)}>{preset.name}</span>
                                    <span className="whitespace-nowrap text-text-tertiary">
                                        {describePreset(preset.patch)}
                                    </span>
                                    <span className="capitalize text-text-tertiary">{preset.category}</span>
                                </Button>
                            );
                        })}
                    </div>
                ) : (
                    <p className="text-compact text-muted-foreground">No presets match your search.</p>
                )}
            </PopoverContent>
        </Popover>
    );
};
