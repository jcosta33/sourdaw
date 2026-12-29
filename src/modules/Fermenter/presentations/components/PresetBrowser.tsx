/**
 * Preset Browser — proper navigation with search, tags, categories.
 * Replaces the single select dropdown with a full browsing experience.
 */
import { type ReactElement, useState } from 'react';

import { Search, Star, ChevronLeft, ChevronRight } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

// Consumer-local shape (docs/architecture/03-typescript-module.md
// §Model isolation across modules). Only the fields this browser renders.
type SoundPreset = {
    id: string;
    name: string;
    category: string;
    tags?: string[];
};

type PresetBrowserProps = {
    currentPresetId?: string | null;
    userPatches: Array<{ id: string; name: string }>;
    presets: SoundPreset[];
    onLoadPreset: (presetId: string) => void;
    onStepPreset?: (presetId: string) => void;
};

const CATEGORIES = [
    { id: 'all', label: 'All', icon: null },
    { id: 'user', label: 'My Patches', color: 'var(--color-accent-peach)' },
    { id: 'synth', label: 'Synth', color: 'var(--color-accent-lavender)' },
    { id: 'bass', label: 'Bass', color: 'var(--color-state-danger)' },
    { id: 'lead', label: 'Lead', color: 'var(--color-accent-peach)' },
    { id: 'pad', label: 'Pad', color: 'var(--color-accent-cyan)' },
    { id: 'keys', label: 'Keys', color: 'var(--color-accent-mint)' },
    { id: 'strings', label: 'Strings', color: 'var(--color-accent-lavender)' },
    { id: 'drums', label: 'Drums', color: 'var(--color-accent-peach)' },
    { id: 'fx', label: 'FX', color: 'var(--color-accent-lavender)' },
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

export const PresetBrowser = ({
    currentPresetId = null,
    userPatches,
    presets,
    onLoadPreset,
    onStepPreset,
}: PresetBrowserProps): ReactElement => {
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');
    const [selectedTag, setSelectedTag] = useState<string | null>(null);

    function stepPreset(direction: -1 | 1): void {
        if (!onStepPreset || filtered.length === 0) {
            return;
        }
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

    // React Compiler handles memoization automatically — no useMemo needed
    let filtered =
        category === 'user'
            ? userPatches.map((p) => ({ id: p.id, name: p.name, category: 'user', tags: [] as string[] }))
            : presets.map((p) => ({
                  id: p.id,
                  name: p.name.replace('Fermenter — ', ''),
                  category: p.category,
                  tags: p.tags || [],
              }));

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

    return (
        <Stack>
            <Row align="center" gap={1} className="py-1">
                <div className="relative min-w-0 flex-1">
                    <Search className="absolute left-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
                    <Input
                        type="text"
                        aria-label="Search presets"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder="Search presets…"
                        className="h-6 w-full rounded border border-border/40 bg-surface-inset pl-6 pr-1 text-[length:var(--text-nano)] text-foreground outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus focus:border-[var(--color-accent-lavender)]"
                    />
                </div>
                {onStepPreset ? (
                    <Row align="center" gap={0.5} shrink={false}>
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            type="button"
                            aria-label="Previous preset"
                            disabled={filtered.length === 0}
                            onClick={() => stepPreset(-1)}
                        >
                            <ChevronLeft className="size-3" />
                        </Button>
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            type="button"
                            aria-label="Next preset"
                            disabled={filtered.length === 0}
                            onClick={() => stepPreset(1)}
                        >
                            <ChevronRight className="size-3" />
                        </Button>
                    </Row>
                ) : null}
            </Row>
            {/* Category pills */}
            <Row align="stretch" wrap gap={0.5} shrink={false} className="border-b border-border/20 py-1">
                {CATEGORIES.map((cat) => {
                    let pillStyle: React.CSSProperties | undefined = undefined;
                    if (category === cat.id && cat.color) {
                        pillStyle = { backgroundColor: cat.color, color: 'var(--color-surface-panel)' };
                    } else if (category === cat.id) {
                        pillStyle = {
                            backgroundColor: 'var(--color-accent-lavender)',
                            color: 'var(--color-surface-panel)',
                        };
                    }

                    return (
                        <Button
                            variant="bare"
                            size="bare"
                            key={cat.id}
                            type="button"
                            aria-pressed={category === cat.id}
                            className={`min-h-6 shrink-0 whitespace-nowrap rounded px-2 text-[length:var(--text-nano)] font-medium transition-colors ${
                                category === cat.id
                                    ? 'text-surface-panel'
                                    : 'text-muted-foreground hover:text-foreground'
                            }`}
                            style={pillStyle}
                            onClick={() => {
                                setCategory(cat.id);
                                setSelectedTag(null);
                            }}
                        >
                            {cat.id === 'user' ? <Star className="mr-0.5 inline size-2.5" /> : null}
                            {cat.label}
                        </Button>
                    );
                })}
            </Row>
            {/* Tag filter (contextual) */}
            {category !== 'user' ? (
                <Row align="stretch" wrap gap={0.5} shrink={false} className="py-0.5">
                    {TAGS.filter((tag) => {
                        // Only show tags that have matching presets in current category
                        return filtered.some((p) => p.tags.includes(tag));
                    })
                        .slice(0, 10)
                        .map((tag) => (
                            <Button
                                variant="bare"
                                size="bare"
                                key={tag}
                                type="button"
                                aria-pressed={selectedTag === tag}
                                className={`min-h-6 min-w-6 rounded px-1.5 text-[length:var(--text-nano)] transition-colors ${
                                    selectedTag === tag
                                        ? 'bg-muted text-foreground'
                                        : 'text-muted-foreground hover:text-foreground'
                                }`}
                                onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
                            >
                                #{tag}
                            </Button>
                        ))}
                </Row>
            ) : null}
            {filtered.length === 0 ? (
                <p role="status" className="px-1 py-2 text-[length:var(--text-nano)] text-muted-foreground">
                    No presets found
                </p>
            ) : (
                <Stack
                    as="section"
                    aria-label="Preset results"
                    tabIndex={0}
                    className="block max-h-48 overflow-y-auto p-0.5 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-border-focus"
                >
                    {filtered.map((preset) => (
                        <Button
                            variant="bare"
                            size="bare"
                            key={preset.id}
                            type="button"
                            className={`flex min-h-6 w-full items-center justify-between rounded px-2 text-left text-[length:var(--text-nano)] whitespace-normal transition-all ${
                                preset.id === currentPresetId
                                    ? 'bg-[var(--color-accent-lavender)]/15 text-foreground'
                                    : 'text-text-secondary hover:bg-surface-raised hover:text-foreground'
                            }`}
                            aria-current={preset.id === currentPresetId ? 'true' : undefined}
                            onClick={() => onLoadPreset(preset.id)}
                        >
                            <span className="min-w-0 wrap-anywhere font-medium">{preset.name}</span>
                            <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                        </Button>
                    ))}
                </Stack>
            )}
            <p className="border-t border-border/20 px-1 pt-1 text-[length:var(--text-nano)] text-muted-foreground">
                {filtered.length} presets
            </p>
        </Stack>
    );
};
