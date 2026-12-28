import { type ReactElement } from 'react';

import { Check } from 'lucide-react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Grid, Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { getAppliedGrinderSnapshotIndex } from '../../../models/GrinderAppliedSnapshot';
import { type GrinderPatch } from '../../../models/GrinderPatch';
import { type GrinderState } from '../../../stores/grinderStore';
import { GRINDER_PRESETS } from '../../../useCases/grinderPresets';
import { recallGrinderSnapshotWithAudio } from '../../../useCases/grinderParamBridge/recallGrinderSnapshotWithAudio';
import { selectRectifierHeavyPreset } from '../../../useCases/selectRectifierHeavyPreset';

import { AMP_MODELS } from './grinderPanelModel';

type GrinderPreset = (typeof GRINDER_PRESETS)[number];

function BrowserCategoryChips({
    categories,
    category,
    setCategory,
}: {
    categories: string[];
    category: string;
    setCategory: (category: string) => void;
}): ReactElement {
    return (
        <Row align="stretch" wrap gap={2} className="[&>button]:max-w-full [&>button]:wrap-anywhere">
            {categories.map((item) => (
                <DawPluginChip
                    key={item}
                    choice
                    active={category === item}
                    tone="amber"
                    size="sm"
                    onClick={() => setCategory(item)}
                >
                    {item}
                </DawPluginChip>
            ))}
        </Row>
    );
}

function BrowserSnapshots({
    deviceId,
    patch,
    appliedSnapshot,
}: {
    deviceId: string;
    patch: GrinderPatch;
    appliedSnapshot: number | null;
}): ReactElement | null {
    if (patch.snapshots.length === 0) {
        return null;
    }

    return (
        <div className="rounded-[18px] border border-white/8 bg-black/20 p-3">
            <div className="text-dense uppercase tracking-[0.22em] text-[var(--color-accent-cyan)]">Snapshots</div>
            <Row align="stretch" wrap gap={2} className="mt-2">
                {patch.snapshots.map((snapshot, index) => (
                    <DawPluginToggle
                        key={snapshot.id}
                        className="max-w-full wrap-anywhere"
                        pressed={appliedSnapshot === index}
                        tone="cyan"
                        size="sm"
                        caps={false}
                        onClick={() => recallGrinderSnapshotWithAudio(deviceId, index)}
                    >
                        {snapshot.name}
                    </DawPluginToggle>
                ))}
            </Row>
        </div>
    );
}

function BrowserPresetCard({
    deviceId,
    patch,
    preset,
    replacePatch,
}: {
    deviceId: string;
    patch: GrinderPatch;
    preset: GrinderPreset;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    const selected = patch.name === preset.patch.name;
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            aria-pressed={selected}
            className={`grinder-window flex w-full flex-col items-start gap-1 px-3 py-2 text-left whitespace-normal ${
                selected ? 'border-[var(--color-accent-amber)]/60 bg-[var(--color-accent-amber)]/10' : ''
            }`}
            onClick={() => {
                if (preset.id === 'gr-rectifier-heavy') {
                    void selectRectifierHeavyPreset(deviceId);
                    return;
                }
                replacePatch({ ...preset.patch, uiSection: patch.uiSection });
            }}
        >
            <Row justify="start" wrap gap={1} className="w-full">
                <span className="text-compact font-medium wrap-anywhere text-text-primary">{preset.name}</span>
                <span className="text-caption uppercase tracking-[0.2em] text-text-secondary">{preset.category}</span>
                {selected ? <Check aria-hidden="true" className="size-4 shrink-0 text-text-primary" /> : null}
            </Row>
            <span className="text-compact text-text-secondary">
                {preset.patch.ampModel === 'clean-twin'
                    ? 'Clean platform'
                    : (AMP_MODELS.find((amp) => amp.id === preset.patch.ampModel)?.label ?? 'House preset')}
            </span>
        </Button>
    );
}

function BrowserPresetGrid({
    deviceId,
    patch,
    filteredPresets,
    replacePatch,
}: {
    deviceId: string;
    patch: GrinderPatch;
    filteredPresets: GrinderPreset[];
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Grid gap={1.5} className="grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))]">
            {filteredPresets.length > 0 ? (
                filteredPresets.map((preset) => (
                    <BrowserPresetCard
                        key={preset.id}
                        deviceId={deviceId}
                        patch={patch}
                        preset={preset}
                        replacePatch={replacePatch}
                    />
                ))
            ) : (
                <div className="col-span-full rounded-[18px] border border-dashed border-white/10 bg-black/18 px-4 py-4 text-[13px] text-text-primary">
                    Nothing matches that search. Clear it or try another tray.
                </div>
            )}
        </Grid>
    );
}

export function GrinderBrowserSection({
    deviceId,
    state: { patch, basePatch },
    replacePatch,
    query,
    category,
    setCategory,
}: {
    deviceId: string;
    state: GrinderState;
    replacePatch: (next: GrinderPatch) => void;
    query: string;
    category: string;
    setCategory: (category: string) => void;
}): ReactElement {
    const appliedSnapshot = getAppliedGrinderSnapshotIndex(patch, basePatch);
    const categories = ['All', ...Array.from(new Set(GRINDER_PRESETS.map((preset) => preset.category)))];
    const filteredPresets = GRINDER_PRESETS.filter(
        (preset) =>
            (category === 'All' || preset.category === category) &&
            `${preset.name} ${preset.category}`.toLowerCase().includes(query.toLowerCase())
    );

    return (
        <Grid as="aside" gap={3} aria-label="Grinder presets" className="min-w-0 auto-rows-max content-start">
            <Grid gap={2.5} className="grinder-window min-w-0 p-3">
                <div className="min-w-0 text-compact wrap-anywhere text-text-primary">
                    Current preset: {patch.name} ·{' '}
                    {AMP_MODELS.find((amp) => amp.id === patch.ampModel)?.label ?? 'Custom amp'}
                </div>
                <Row
                    justify="between"
                    wrap
                    gap={1}
                    className="text-dense uppercase tracking-[0.22em] text-text-primary"
                >
                    <span>{category}</span>
                    <span>{filteredPresets.length} shown</span>
                </Row>
                <BrowserCategoryChips categories={categories} category={category} setCategory={setCategory} />
                <BrowserSnapshots deviceId={deviceId} patch={patch} appliedSnapshot={appliedSnapshot} />
                <BrowserPresetGrid
                    deviceId={deviceId}
                    patch={patch}
                    filteredPresets={filteredPresets}
                    replacePatch={replacePatch}
                />
            </Grid>
        </Grid>
    );
}
