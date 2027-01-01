import { type ComponentProps, type ReactElement, useId, useRef, useState } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { useFocusScrollHold } from '#/components/daw/useFocusScrollHold';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { DEVICE_EDITOR_SELECTOR } from '#/utils/UI/isDeviceEditorControlTarget';

type DevicePreset = { id: string; name: string; description?: string };

type DevicePresetCategory = { category: string; presets: readonly DevicePreset[] };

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

// The popover's focus trap wraps round without scrolling. A pointer press must not scroll: the row would move
// before the click lands.
function scrollToKeyboardFocus(row: HTMLElement): void {
    if (row.matches(':focus-visible')) {
        scrollRowIntoList(row);
    }
}

/** The groups the category and search leave, without the ones left empty. */
function filterGroups(
    groups: readonly DevicePresetCategory[],
    search: string,
    category: string
): DevicePresetCategory[] {
    const searchTerm = search.trim().toLowerCase();

    const groupsInCategory = groups.filter((group) => category === 'all' || group.category === category);
    const searchedGroups = groupsInCategory.map((group) => ({
        category: group.category,
        presets: group.presets.filter((preset) =>
            `${preset.name} ${group.category}`.toLowerCase().includes(searchTerm)
        ),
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

type PresetKeyProps = ComponentProps<'button'> & { presetName: string; current: boolean; descriptionId?: string };

/**
 * The row's key. It drops the description an open tooltip adds: the key already describes itself with the same
 * text, which would be read twice.
 */
const PresetKey = ({
    presetName,
    current,
    descriptionId,
    'aria-describedby': _tooltipDescription,
    className,
    ...props
}: PresetKeyProps): ReactElement => {
    // The name has its own colour, so the row's hover colour cannot reach it.
    const nameTone = current ? 'text-choice' : 'text-text-secondary group-hover/preset-row:text-choice';
    // Half the chosen row's fill, as a segment has under the pointer, over the shared row's raised tint.
    const hoverFill = current ? undefined : 'hover:bg-choice-fill-hover';

    return (
        <Button
            {...props}
            type="button"
            variant="row"
            size="sm"
            aria-describedby={descriptionId}
            aria-pressed={current}
            className={cn('group/preset-row', hoverFill, className)}
        >
            <span className={cn('min-w-0 truncate', nameTone)}>{presetName}</span>
        </Button>
    );
};

type PresetRowProps = { preset: DevicePreset; current: boolean; onChoose: (id: string) => void; onClose: () => void };

const DescribedPresetRow = ({
    preset,
    description,
    current,
    onChoose,
    onClose,
}: PresetRowProps & { description: string }): ReactElement => {
    const descriptionId = useId();
    const [isTooltipOpen, setIsTooltipOpen] = useState(false);
    const focusScrollHold = useFocusScrollHold();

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
                    scrollToKeyboardFocus(event.currentTarget);
                }}
                onBlur={focusScrollHold.release}
                onPointerDown={focusScrollHold.release}
                onClick={focusScrollHold.release}
            >
                <PresetKey
                    ref={current ? revealCurrentPreset : undefined}
                    presetName={preset.name}
                    current={current}
                    descriptionId={descriptionId}
                    onClick={() => onChoose(preset.id)}
                />
            </TooltipTrigger>
            <span id={descriptionId} hidden>
                {description}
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
                {description}
            </TooltipContent>
        </Tooltip>
    );
};

const PresetRow = (props: PresetRowProps): ReactElement => {
    const { preset, current, onChoose } = props;
    if (preset.description !== undefined) {
        return <DescribedPresetRow {...props} description={preset.description} />;
    }

    return (
        <PresetKey
            ref={current ? revealCurrentPreset : undefined}
            presetName={preset.name}
            current={current}
            onFocus={(event) => scrollToKeyboardFocus(event.currentTarget)}
            onClick={() => onChoose(preset.id)}
        />
    );
};

type PresetRowsProps = {
    presets: readonly DevicePreset[];
    currentName: string;
    onChoose: (id: string) => void;
    onClose: () => void;
};

const PresetRows = ({ presets, currentName, onChoose, onClose }: PresetRowsProps): ReactElement => (
    <>
        {presets.map((preset) => (
            <PresetRow
                key={preset.id}
                preset={preset}
                current={preset.name === currentName}
                onChoose={onChoose}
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

/** What the key, the search, the count and the list call the things they offer. */
type DevicePresetMenuWords = {
    openKey: string;
    searchPlaceholder: string;
    searchLabel: string;
    one: string;
    many: string;
    empty: string;
    popoverLabel: string;
    categoriesLabel: string;
    rowsLabel: string;
    /** For words whose count does not fit the width the presets' count takes. */
    countWidth?: string;
};

const presetWords = (deviceName: string): DevicePresetMenuWords => ({
    openKey: 'Presets',
    searchPlaceholder: 'Search presets',
    searchLabel: `Search ${deviceName} presets`,
    one: 'preset',
    many: 'presets',
    empty: 'No presets match your search.',
    popoverLabel: `${deviceName} presets`,
    categoriesLabel: 'Preset categories',
    rowsLabel: 'Factory presets',
});

type PresetSearchProps = {
    words: DevicePresetMenuWords;
    search: string;
    onSearchChange: (search: string) => void;
    presetCount: number;
};

/**
 * The search field and how many presets it leaves. It reaches and reserves like the list below, so both end
 * together beside either kind of scrollbar. The one-pixel padding keeps the field's focus ring from being clipped.
 */
const PresetSearch = ({ words, search, onSearchChange, presetCount }: PresetSearchProps): ReactElement => (
    <div className="-my-px -mr-2 -ml-px shrink-0 overflow-hidden py-px pl-px [scrollbar-gutter:stable]">
        <Row align="center" gap={2} className="w-[min(100%,100cqi)]">
            <DawSearchInput
                value={search}
                onChange={onSearchChange}
                placeholder={words.searchPlaceholder}
                aria-label={words.searchLabel}
                className="flex-1"
            />
            <span
                className={cn(
                    'w-[4.5rem] shrink-0 whitespace-nowrap text-right text-compact tabular-nums text-muted-foreground',
                    words.countWidth
                )}
            >
                {presetCount} {presetCount === 1 ? words.one : words.many}
            </span>
        </Row>
    </div>
);

type PresetCategoryKeysProps = {
    groups: readonly DevicePresetCategory[];
    label: string;
    category: string;
    onCategoryChange: (category: string) => void;
};

/** A key for each group's category, after one that shows them all. */
const PresetCategoryKeys = ({ groups, label, category, onCategoryChange }: PresetCategoryKeysProps): ReactElement => {
    const categories = ['all', ...groups.map((group) => group.category)];

    return (
        <DawKeySlot size="panel" keepKeyWidths role="group" aria-label={label}>
            {categories.map((entry) => (
                <Button
                    key={entry}
                    type="button"
                    variant="segment"
                    size="panel-segment"
                    aria-pressed={category === entry}
                    onClick={() => onCategoryChange(entry)}
                >
                    <span className="capitalize">{entry === 'all' ? 'All' : entry}</span>
                </Button>
            ))}
        </DawKeySlot>
    );
};

type DevicePresetMenuProps = {
    deviceName: string;
    groups: readonly DevicePresetCategory[];
    currentName: string;
    onChoose: (id: string) => void;
    /** For a device whose list is not of presets. */
    words?: DevicePresetMenuWords;
};

/** The Presets key and the factory list it opens. The search and category outlast the list being closed. */
export const DevicePresetMenu = ({
    deviceName,
    groups,
    currentName,
    onChoose,
    words = presetWords(deviceName),
}: DevicePresetMenuProps): ReactElement => {
    const [isOpen, setIsOpen] = useState(false);
    const [belongsToDeviceEditor, setBelongsToDeviceEditor] = useState(false);
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');
    const triggerRef = useRef<HTMLButtonElement>(null);

    const handleOpenChange = (open: boolean): void => {
        setBelongsToDeviceEditor(open && Boolean(triggerRef.current?.closest(DEVICE_EDITOR_SELECTOR)));
        setIsOpen(open);
    };

    const shownGroups = filterGroups(groups, search, category);
    const presetCount = shownGroups.reduce((count, group) => count + group.presets.length, 0);
    const rowProps = { currentName, onChoose, onClose: () => handleOpenChange(false) };

    return (
        <Popover open={isOpen} onOpenChange={handleOpenChange}>
            <PopoverTrigger asChild>
                <Button ref={triggerRef} type="button" size="panel">
                    {words.openKey}
                </Button>
            </PopoverTrigger>
            {/* The list scrolls inside, so the popover itself never does. */}
            <PopoverContent
                aria-label={words.popoverLabel}
                align="start"
                data-device-editor-popover={belongsToDeviceEditor ? '' : undefined}
                className="@container flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[21.5rem] flex-col gap-2 overflow-hidden"
                onEscapeKeyDown={(event) => {
                    if (escapeKeepsList(event)) {
                        event.preventDefault();
                    }
                }}
            >
                <PresetSearch words={words} search={search} onSearchChange={setSearch} presetCount={presetCount} />
                {groups.length > 1 && (
                    <PresetCategoryKeys
                        groups={groups}
                        label={words.categoriesLabel}
                        category={category}
                        onCategoryChange={setCategory}
                    />
                )}
                {presetCount > 0 ? (
                    // The list reaches the popover's right edge, so a scrollbar's reserved space takes the place of
                    // the padding. The rows stop at the popover's inner width, which keeps them off the edge
                    // where a scrollbar reserves nothing.
                    <div
                        role="group"
                        aria-label={words.rowsLabel}
                        data-preset-list
                        className="relative -mr-2 min-h-0 overflow-y-auto [scrollbar-gutter:stable]"
                    >
                        <div className="flex w-[min(100%,100cqi)] flex-col">
                            {shownGroups.map((group) =>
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
                    <p role="status" className="text-compact text-muted-foreground">
                        {words.empty}
                    </p>
                )}
            </PopoverContent>
        </Popover>
    );
};
