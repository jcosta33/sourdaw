import { type ComponentProps, type ReactElement, useId, useRef, useState } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { GLUTEN_PRESET_GROUPS, type GlutenPreset, type GlutenPresetGroup } from '../../useCases/glutenPresets';
import { selectGlutenFactoryPreset } from '../../useCases/selectGlutenFactoryPreset';
import { describePreset } from '../helpers/formatGlutenValue';

const CATEGORIES = ['all', ...GLUTEN_PRESET_GROUPS.map((group) => group.category)];

/**
 * Scrolls the list, and nothing around it, by the least that shows the whole row. It measures in layout pixels,
 * which the popover's opening zoom leaves alone.
 */
function scrollRowIntoList(row: HTMLElement): void {
    const list = row.closest<HTMLElement>('[data-preset-list]');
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
}

/** Shows the current preset's row. It waits a frame: the popover has no height limit until it has been placed. */
function revealCurrentPreset(row: HTMLButtonElement | null): void {
    if (!row) {
        return;
    }
    requestAnimationFrame(() => scrollRowIntoList(row));
}

/** The groups the category and search leave, without the ones left empty. */
function filterGroups(search: string, category: string): GlutenPresetGroup[] {
    const searchTerm = search.trim().toLowerCase();
    const matchesSearch = (preset: GlutenPreset): boolean =>
        `${preset.name} ${preset.category}`.toLowerCase().includes(searchTerm);

    const groupsInCategory = GLUTEN_PRESET_GROUPS.filter((group) => category === 'all' || group.category === category);
    const searchedGroups = groupsInCategory.map((group) => ({
        category: group.category,
        presets: group.presets.filter(matchesSearch),
    }));

    return searchedGroups.filter((group) => group.presets.length > 0);
}

/**
 * Whether this Escape leaves the list open. A search field with text takes it to clear itself, and a held key's
 * repeats do nothing more, so one press never also closes the list.
 */
function escapeKeepsList(event: KeyboardEvent): boolean {
    const clearsSearch = event.target instanceof HTMLInputElement && event.target.value !== '';
    return clearsSearch || event.repeat;
}

/**
 * Covers the scroll that brings a focused row into view, which would close its tooltip. The browser sends that
 * scroll event ahead of the next frame's callbacks, so a hold ends with that frame.
 */
const useFocusScrollHold = (): { start: () => void; release: () => void; isHeld: () => boolean } => {
    const frameRef = useRef(0);

    const release = (): void => {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = 0;
    };
    const start = (): void => {
        release();
        frameRef.current = requestAnimationFrame(() => {
            frameRef.current = 0;
        });
    };
    const isHeld = (): boolean => frameRef.current !== 0;

    return { start, release, isHeld };
};

type PresetKeyProps = ComponentProps<'button'> & { descriptionId: string };

/**
 * The row's key. It drops the description an open tooltip adds: the key already describes itself with the same
 * settings, which would be read twice.
 */
const PresetKey = ({
    descriptionId,
    'aria-describedby': _tooltipDescription,
    ...props
}: PresetKeyProps): ReactElement => (
    <Button {...props} type="button" variant="row" size="sm" aria-describedby={descriptionId} />
);

type PresetRowProps = { deviceId: string; preset: GlutenPreset; current: boolean; onClose: () => void };

const PresetRow = ({ deviceId, preset, current, onClose }: PresetRowProps): ReactElement => {
    const descriptionId = useId();
    const [isTooltipOpen, setIsTooltipOpen] = useState(false);
    const focusScrollHold = useFocusScrollHold();
    const settings = describePreset(preset.patch);
    // The name has its own colour, so the row's hover colour cannot reach it.
    const nameTone = current ? 'text-choice' : 'text-text-secondary group-hover/preset-row:text-choice';
    // Half the chosen row's fill, as a segment has under the pointer, over the shared row's raised tint.
    const hoverFill = current ? undefined : 'hover:bg-choice-fill-hover';

    return (
        <Tooltip
            open={isTooltipOpen}
            onOpenChange={(open) => {
                if (open || !focusScrollHold.isHeld()) {
                    setIsTooltipOpen(open);
                }
            }}
        >
            <TooltipTrigger
                asChild
                // Each way of closing it on purpose ends the hold first: here, on Escape and on a press.
                onFocus={(event) => {
                    focusScrollHold.start();
                    // The popover's focus trap wraps round without scrolling. A pointer press must not scroll: the
                    // row would move before the click lands.
                    if (event.currentTarget.matches(':focus-visible')) {
                        scrollRowIntoList(event.currentTarget);
                    }
                }}
                onBlur={focusScrollHold.release}
                onPointerDown={focusScrollHold.release}
                onClick={focusScrollHold.release}
            >
                <PresetKey
                    ref={current ? revealCurrentPreset : undefined}
                    descriptionId={descriptionId}
                    aria-pressed={current}
                    className={cn('group/preset-row', hoverFill)}
                    onClick={() => {
                        void selectGlutenFactoryPreset(deviceId, preset.id);
                    }}
                >
                    <span className={cn('min-w-0 truncate', nameTone)}>{preset.name}</span>
                </PresetKey>
            </TooltipTrigger>
            <span id={descriptionId} hidden>
                {settings}
            </span>
            <TooltipContent
                side="right"
                // The tooltip is the top layer while it shows, so Escape reaches it and not the list.
                onEscapeKeyDown={(event) => {
                    focusScrollHold.release();
                    if (!escapeKeepsList(event)) {
                        onClose();
                    }
                }}
            >
                {settings}
            </TooltipContent>
        </Tooltip>
    );
};

type PresetRowsProps = {
    deviceId: string;
    presets: readonly GlutenPreset[];
    presetName: string;
    onClose: () => void;
};

const PresetRows = ({ deviceId, presets, presetName, onClose }: PresetRowsProps): ReactElement => (
    <>
        {presets.map((preset) => (
            <PresetRow
                key={preset.id}
                deviceId={deviceId}
                preset={preset}
                current={preset.patch.name === presetName}
                onClose={onClose}
            />
        ))}
    </>
);

/** One category's rows under its heading. It stays unpositioned, so a row's offset is measured from the list. */
const PresetGroup = ({ category, ...rows }: PresetRowsProps & { category: string }): ReactElement => {
    const headingId = useId();

    return (
        <div role="group" aria-labelledby={headingId} className="group/preset-group flex flex-col">
            {/* The first heading sits under the category keys, whose gap already gives it its room. */}
            <DawEyebrowLabel id={headingId} className="px-2 pt-2 pb-0.5 capitalize group-first/preset-group:pt-0">
                {category}
            </DawEyebrowLabel>
            <PresetRows {...rows} />
        </div>
    );
};

type PresetSearchProps = { search: string; onSearchChange: (search: string) => void; presetCount: number };

/**
 * The search field and how many presets it leaves. It reaches and reserves like the list below, so both end
 * together beside either kind of scrollbar. The one-pixel padding keeps the field's focus ring from being clipped.
 */
const PresetSearch = ({ search, onSearchChange, presetCount }: PresetSearchProps): ReactElement => (
    <div className="-my-px -mr-2 -ml-px shrink-0 overflow-hidden py-px pl-px [scrollbar-gutter:stable]">
        <Row align="center" gap={2} className="w-[min(100%,100cqi)]">
            <DawSearchInput
                value={search}
                onChange={onSearchChange}
                placeholder="Search presets"
                aria-label="Search Gluten presets"
                className="flex-1"
            />
            <span className="w-[4.5rem] shrink-0 text-right text-compact tabular-nums text-muted-foreground">
                {presetCount} {presetCount === 1 ? 'preset' : 'presets'}
            </span>
        </Row>
    </div>
);

/** The Presets key and the factory list it opens. The search and category outlast the list being closed. */
export const GlutenPresetMenu = ({ deviceId, presetName }: { deviceId: string; presetName: string }): ReactElement => {
    const [isOpen, setIsOpen] = useState(false);
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');

    const groups = filterGroups(search, category);
    const presetCount = groups.reduce((count, group) => count + group.presets.length, 0);
    const rowProps = { deviceId, presetName, onClose: () => setIsOpen(false) };

    return (
        <Popover open={isOpen} onOpenChange={setIsOpen}>
            <PopoverTrigger asChild>
                <Button type="button" size="panel">
                    Presets
                </Button>
            </PopoverTrigger>
            {/* The list scrolls inside, so the popover itself never does. */}
            <PopoverContent
                aria-label="Gluten presets"
                align="start"
                className="@container flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[21.5rem] flex-col gap-2 overflow-hidden"
                onEscapeKeyDown={(event) => {
                    if (escapeKeepsList(event)) {
                        event.preventDefault();
                    }
                }}
            >
                <PresetSearch search={search} onSearchChange={setSearch} presetCount={presetCount} />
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
                {presetCount > 0 ? (
                    // The list reaches the popover's right edge, so a scrollbar's reserved space takes the place of
                    // the padding. The rows stop at the popover's inner width, which keeps them off the edge
                    // where a scrollbar reserves nothing.
                    <div
                        role="group"
                        aria-label="Factory presets"
                        data-preset-list
                        className="relative -mr-2 min-h-0 overflow-y-auto [scrollbar-gutter:stable]"
                    >
                        <div className="flex w-[min(100%,100cqi)] flex-col">
                            {groups.map((group) =>
                                category === 'all' ? (
                                    <PresetGroup
                                        key={group.category}
                                        category={group.category}
                                        presets={group.presets}
                                        {...rowProps}
                                    />
                                ) : (
                                    <PresetRows key={group.category} presets={group.presets} {...rowProps} />
                                )
                            )}
                        </div>
                    </div>
                ) : (
                    <p className="text-compact text-muted-foreground">No presets match your search.</p>
                )}
            </PopoverContent>
        </Popover>
    );
};
