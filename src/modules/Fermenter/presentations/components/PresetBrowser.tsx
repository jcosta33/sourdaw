/**
 * Fermenter's preset list: the search field and count, the category and tag keys, and the results, which take the
 * height that is left and scroll inside it. Every part starts on the list's left edge.
 */
import { type ReactElement, useId } from 'react';

import { Search } from 'lucide-react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { cn } from '#/utils/Styles/cn';

import { filterPresets, type PresetFilter, type SoundPreset } from '../hooks/usePresetFilter';

type PresetBrowserProps = {
    currentPresetId?: string | null;
    userPatches: Array<{ id: string; name: string }>;
    presets: SoundPreset[];
    filter: PresetFilter;
    onLoadPreset: (presetId: string) => void;
};

type PresetResult = ReturnType<typeof filterPresets>[number];

const CATEGORIES = [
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

const TAGS = [
    'fermenter',
    'analog',
    'fm',
    'physical',
    'granular',
    'additive',
    'acid',
    'warm',
    'aggressive',
    'ambient',
    'unison',
    'warp',
    'moog',
    'diode',
];

/** A saved patch has no category of its own to print beside it. */
function categoryLabel(categoryId: string): string | undefined {
    if (categoryId === 'user') {
        return undefined;
    }
    return CATEGORIES.find((category) => category.id === categoryId)?.label;
}

const MOST_TAGS = 10;

/**
 * The tags the results carry, no more than the limit. The one last pressed is always among them, at its own place
 * in the order, so that its key is not removed while it has the focus.
 */
function offeredTags(category: string, pressedTag: string | null, results: PresetResult[]): string[] {
    if (category === 'user') {
        return [];
    }
    const carried = TAGS.filter((tag) => tag === pressedTag || results.some((preset) => preset.tags.includes(tag)));
    const first = carried.slice(0, MOST_TAGS);

    if (pressedTag === null || first.includes(pressedTag) || !carried.includes(pressedTag)) {
        return first;
    }
    return [...first.slice(0, MOST_TAGS - 1), pressedTag];
}

/** The count's room at the right of the head row is followed by the close key's, which the panel places there. */
function SearchRow({
    search,
    count,
    onSearch,
}: {
    search: string;
    count: number;
    onSearch: (search: string) => void;
}): ReactElement {
    return (
        <div className="flex h-7 shrink-0 items-center gap-2.5 pr-[38px]">
            <div className="relative min-w-0 flex-1">
                <Search
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-text-tertiary"
                />
                <Input
                    type="text"
                    aria-label="Search presets"
                    value={search}
                    onChange={(event) => onSearch(event.target.value)}
                    placeholder="Search presets"
                    className="h-7 py-0 pr-2 pl-7 text-xs"
                />
            </div>
            <p className="shrink-0 text-xs text-text-tertiary tabular-nums">
                {count === 1 ? '1 preset' : `${count} presets`}
            </p>
        </div>
    );
}

function ChipRow({
    chips,
    chosen,
    onChoose,
}: {
    chips: Array<{ id: string; label: string }>;
    chosen: string | null;
    onChoose: (id: string) => void;
}): ReactElement {
    return (
        <DawKeySlot size="panel" keepKeyWidths>
            {chips.map((chip) => (
                <Button
                    key={chip.id}
                    type="button"
                    variant="segment"
                    size="panel-segment"
                    aria-pressed={chosen === chip.id}
                    onClick={() => onChoose(chip.id)}
                >
                    {chip.label}
                </Button>
            ))}
        </DawKeySlot>
    );
}

function PresetRow({
    name,
    category,
    loaded,
    onLoad,
}: {
    name: string;
    category: string | undefined;
    loaded: boolean;
    onLoad: () => void;
}): ReactElement {
    const categoryId = useId();

    return (
        <Button
            type="button"
            variant="row"
            // The category describes the row rather than joining its name, which stays the preset's.
            aria-describedby={category === undefined ? undefined : categoryId}
            aria-current={loaded ? 'true' : undefined}
            // A name that is not chosen is printed above the category's strength, not at the shared row's idle one.
            className={cn(
                'min-w-0 px-2 py-[5px] focus-visible:outline-1 focus-visible:-outline-offset-1 forced-colors:focus-visible:-outline-offset-2',
                !loaded && 'text-text-secondary'
            )}
            onClick={onLoad}
        >
            {/* The name is user text: its own direction, and it breaks anywhere rather than widen the list. */}
            <span dir="auto" className="min-w-0 flex-1 wrap-anywhere">
                {name}
            </span>
            {category === undefined ? null : (
                <span id={categoryId} aria-hidden="true" className="shrink-0 text-text-tertiary">
                    {category}
                </span>
            )}
        </Button>
    );
}

/** The rows run across the columns, so that scrolling keeps the reading order. */
function PresetResults({
    results,
    showCategory,
    currentPresetId,
    onLoadPreset,
}: {
    results: PresetResult[];
    showCategory: boolean;
    currentPresetId: string | null;
    onLoadPreset: (presetId: string) => void;
}): ReactElement {
    if (results.length === 0) {
        return (
            <p role="status" className="px-2 py-[5px] text-xs text-muted-foreground">
                No presets found
            </p>
        );
    }

    return (
        // Out of the flow, so that its length never sets the height of the window's body.
        <Stack
            as="section"
            aria-label="Preset results"
            tabIndex={0}
            className="absolute inset-0 grid auto-rows-min grid-cols-1 content-start gap-x-2 overflow-y-auto focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring @min-[30rem]/presets:grid-cols-2 @min-[46rem]/presets:grid-cols-3"
        >
            {results.map((preset) => (
                <PresetRow
                    key={preset.id}
                    name={preset.name}
                    category={showCategory ? categoryLabel(preset.category) : undefined}
                    loaded={preset.id === currentPresetId}
                    onLoad={() => onLoadPreset(preset.id)}
                />
            ))}
        </Stack>
    );
}

export const PresetBrowser = ({
    currentPresetId = null,
    userPatches,
    presets,
    filter,
    onLoadPreset,
}: PresetBrowserProps): ReactElement => {
    const { search, category, selectedTag, pressedTag, setSearch, chooseCategory, toggleTag } = filter;
    const results = filterPresets(presets, userPatches, filter);

    const tagChips = offeredTags(category, pressedTag, results).map((tag) => ({ id: tag, label: tag }));

    return (
        <div className="@container/presets flex flex-1 flex-col">
            <SearchRow search={search} count={results.length} onSearch={setSearch} />

            {/* Each key slot keeps 2px above and below, which these margins count towards the drawn gaps. */}
            <div className="mt-2 shrink-0">
                <ChipRow chips={CATEGORIES} chosen={category} onChoose={chooseCategory} />
            </div>
            {tagChips.length > 0 ? (
                <div className="mt-0.5 shrink-0">
                    <ChipRow chips={tagChips} chosen={selectedTag} onChoose={toggleTag} />
                </div>
            ) : null}

            <div aria-hidden="true" className="daw-groove-x mt-3 mb-3.5 h-0.5 shrink-0" />

            <div className="relative min-h-40 flex-1">
                <PresetResults
                    results={results}
                    showCategory={category === 'all' || search !== ''}
                    currentPresetId={currentPresetId}
                    onLoadPreset={onLoadPreset}
                />
            </div>
        </div>
    );
};
