import { type ReactElement, useState } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { cn } from '#/utils/Styles/cn';

import { GLUTEN_PRESETS, type GlutenPreset } from '../../useCases/glutenPresets';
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

function filterPresets(search: string, category: string): GlutenPreset[] {
    const searchTerm = search.trim().toLowerCase();

    return GLUTEN_PRESETS.filter((preset) => {
        const matchesCategory = category === 'all' ? true : preset.category === category;
        const matchesSearch =
            searchTerm.length === 0 ? true : `${preset.name} ${preset.category}`.toLowerCase().includes(searchTerm);
        return matchesCategory && matchesSearch;
    });
}

type PresetRowProps = { deviceId: string; preset: GlutenPreset; current: boolean };

const PresetRow = ({ deviceId, preset, current }: PresetRowProps): ReactElement => {
    // The name has its own colour, so the row's hover colour cannot reach it.
    const nameTone = current ? 'text-choice' : 'text-text-secondary group-hover/preset-row:text-choice';
    // Half the chosen row's fill, as a segment has under the pointer, over the shared row's raised tint.
    const hoverFill = current ? undefined : 'hover:bg-choice-fill-hover';

    return (
        <Button
            ref={current ? revealCurrentPreset : undefined}
            type="button"
            variant="row"
            size="sm"
            aria-pressed={current}
            className={cn('group/preset-row col-span-3 grid grid-cols-subgrid gap-x-3', hoverFill)}
            onClick={() => {
                void selectGlutenFactoryPreset(deviceId, preset.id);
            }}
        >
            <span className={cn('truncate', nameTone)} title={preset.name}>
                {preset.name}
            </span>
            <span className="whitespace-nowrap text-text-tertiary">{describePreset(preset.patch)}</span>
            <span className="capitalize text-text-tertiary">{preset.category}</span>
        </Button>
    );
};

/** The Presets key and the factory list it opens. The search and category outlast the list being closed. */
export const GlutenPresetMenu = ({ deviceId, presetName }: { deviceId: string; presetName: string }): ReactElement => {
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');

    const filteredPresets = filterPresets(search, category);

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
                className="@container flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[26rem] flex-col gap-2 overflow-hidden"
                onEscapeKeyDown={(event) => {
                    // A search field with text takes this Escape to clear itself; the list stays. A held key's
                    // repeats do nothing more, so one press never also closes the list.
                    const clearsSearch = event.target instanceof HTMLInputElement && event.target.value !== '';
                    if (clearsSearch || event.repeat) {
                        event.preventDefault();
                    }
                }}
            >
                {/* Reaches and reserves like the list below, so both end together beside either kind of scrollbar.
                    The one-pixel padding keeps the search field's focus ring from being clipped. */}
                <div className="-my-px -mr-2 -ml-px shrink-0 overflow-hidden py-px pl-px [scrollbar-gutter:stable]">
                    <Row align="center" gap={2} className="w-[min(100%,100cqi)]">
                        <DawSearchInput
                            value={search}
                            onChange={setSearch}
                            placeholder="Search presets"
                            aria-label="Search Gluten presets"
                            className="flex-1"
                        />
                        <span className="w-[4.5rem] shrink-0 text-right text-compact tabular-nums text-muted-foreground">
                            {filteredPresets.length} {filteredPresets.length === 1 ? 'preset' : 'presets'}
                        </span>
                    </Row>
                </div>
                <DawKeySlot size="panel" keepKeyWidths role="group" aria-label="Preset categories">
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
                    // The list reaches the popover's right edge, so a scrollbar's reserved space takes the place of
                    // the padding. The tracks stop at the popover's inner width, which keeps rows off the edge
                    // where a scrollbar reserves nothing.
                    <div
                        role="group"
                        aria-label="Factory presets"
                        className="relative -mr-2 grid min-h-0 grid-cols-[minmax(0,calc(min(100%,100cqi)-8.5rem-4.5rem-1.5rem))_8.5rem_4.5rem] content-start gap-x-3 overflow-y-auto [scrollbar-gutter:stable]"
                    >
                        {filteredPresets.map((preset) => (
                            <PresetRow
                                key={preset.id}
                                deviceId={deviceId}
                                preset={preset}
                                current={preset.patch.name === presetName}
                            />
                        ))}
                    </div>
                ) : (
                    <p className="text-compact text-muted-foreground">No presets match your search.</p>
                )}
            </PopoverContent>
        </Popover>
    );
};
