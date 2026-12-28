import { type ReactElement } from 'react';

import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Grid, Row, Stack } from '#/components/layout';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { type BacteriaPreset, BACTERIA_PRESETS } from '../../useCases/bacteriaPresets';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BacteriaInputGainKnob } from './BacteriaInputGainKnob';
import { BacteriaMixKnob } from './BacteriaMixKnob';
import { BandsDeck, BandsHero } from './BacteriaPanelBandSections';
import { MorphDeck, MorphHero } from './BacteriaPanelMorphSections';
import {
    BChip,
    BandMeters,
    K,
    MetricCell,
    SectionHeader,
    TASKS,
    formatValue,
    getPresetCategories,
} from './BacteriaPanelParts';
import { ModDeck, ModHero, RouteDeck, RouteHero, SplitDeck, SplitHero } from './BacteriaPanelStageSections';

type BacteriaPanelSectionProps = { panel: BacteriaPanelModel };

const BacteriaTaskNavigation = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <div role="group" className="grid grid-cols-5 gap-1" aria-label="Bacteria tasks">
        {TASKS.map((entry) => (
            <BChip
                key={entry}
                choice
                size="xs"
                caps={false}
                className="min-w-0 px-1"
                active={panel.task === entry}
                onClick={() => panel.selectTask(entry)}
            >
                {entry}
            </BChip>
        ))}
    </div>
);

export const BacteriaHeader = ({ panel }: BacteriaPanelSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <header className="bacteria-window min-w-0 space-y-1 p-1.5">
            <Row gap={1} className="min-w-0">
                <span className="shrink-0 text-compact font-semibold">Bacteria</span>
                <DawSearchInput
                    ref={panel.setSearchInput}
                    id={`${panel.instanceId}-search`}
                    value={panel.presetQuery}
                    onChange={panel.changePresetQuery}
                    onFocus={panel.openPicker}
                    onClick={panel.openPicker}
                    onKeyDown={panel.handleSearchKeyDown}
                    placeholder="Search cultures"
                    aria-label="Search Bacteria presets"
                    aria-controls={panel.pickerOpen ? panel.pickerId : undefined}
                    size="micro"
                />
                <BChip
                    active={Boolean(state.patch.bypass)}
                    onClick={() => panel.setParam('bypass', !state.patch.bypass)}
                >
                    {state.patch.bypass ? 'Bypassed' : 'Live'}
                </BChip>
            </Row>
            <div className="truncate text-micro text-muted-foreground">{state.patch.name}</div>
            <BacteriaTaskNavigation panel={panel} />
        </header>
    );
};

export const BacteriaBandTabs = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <Row wrap gap={1}>
        {Array.from({ length: panel.state.patch.bandCount }, (_, index) => (
            <BChip
                key={index}
                choice
                active={panel.state.activeBand === index}
                onClick={() => panel.setActiveBand(index)}
            >
                Band {index + 1}
            </BChip>
        ))}
        <DawPluginLed tone="mint">{panel.moduleMeta.label}</DawPluginLed>
    </Row>
);

export const BacteriaGainRow = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <Stack gap={1} className="bacteria-window min-h-0 p-2">
        <Grid gap={3} className="grid-cols-3 justify-items-center">
            <BacteriaInputGainKnob
                key={panel.deviceId}
                deviceId={panel.deviceId}
                committedValue={panel.state.patch.inputGain}
            />
            <K
                v={panel.state.patch.outputGain}
                k="outputGain"
                label="Output"
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                def={0}
                unit="dB"
                onGlobalChange={panel.setGlobalParam}
            />
            <BacteriaMixKnob
                key={`${panel.deviceId}:mix`}
                deviceId={panel.deviceId}
                committedValue={panel.state.patch.mix}
            />
        </Grid>
    </Stack>
);

function matchesPresetQuery(preset: BacteriaPreset, normalizedQuery: string): boolean {
    if (normalizedQuery.length === 0) {
        return true;
    }
    return (
        preset.name.toLowerCase().includes(normalizedQuery) || preset.category.toLowerCase().includes(normalizedQuery)
    );
}

function filterPresets(query: string, category: string): BacteriaPreset[] {
    const normalizedQuery = query.trim().toLowerCase();
    return BACTERIA_PRESETS.filter((preset) => {
        if (category !== 'All' && preset.category !== category) {
            return false;
        }
        return matchesPresetQuery(preset, normalizedQuery);
    });
}

const PresetCategoryChips = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <Row wrap gap={1}>
        {getPresetCategories().map((entry) => (
            <BChip
                key={entry}
                choice
                active={panel.presetCategory === entry}
                onClick={() => panel.changePresetCategory(entry)}
            >
                {entry}
            </BChip>
        ))}
    </Row>
);

const PresetRow = ({ panel, preset }: BacteriaPanelSectionProps & { preset: BacteriaPreset }): ReactElement => {
    const active = preset.patch.name === panel.state.patch.name;
    return (
        <Stack
            as="button"
            align="start"
            gap={1}
            className={`bacteria-window w-full px-3 py-2 text-left wrap-anywhere ${
                active ? 'border-[var(--color-accent-mint-bright)]/35' : ''
            }`}
            onClick={() => panel.selectPreset(preset.id)}
        >
            <span className="text-compact font-medium text-foreground">{preset.name}</span>
            <span className="text-micro uppercase tracking-[0.22em] text-muted-foreground">{preset.category}</span>
        </Stack>
    );
};

const PresetList = ({ panel, presets }: BacteriaPanelSectionProps & { presets: BacteriaPreset[] }): ReactElement => (
    <Stack gap={1} className="max-h-48 overflow-y-auto overscroll-contain px-2 py-2">
        {presets.length > 0 ? (
            presets.map((preset) => <PresetRow key={preset.id} panel={panel} preset={preset} />)
        ) : (
            <Stack
                align="center"
                justify="center"
                className="h-full px-4 text-center text-compact text-muted-foreground"
            >
                Nothing matches that jar label yet.
            </Stack>
        )}
    </Stack>
);

const PresetDrawer = ({ panel, presets }: BacteriaPanelSectionProps & { presets: BacteriaPreset[] }): ReactElement => (
    <Stack className="bacteria-window min-w-0">
        <Row justify="between" wrap gap={2} className="border-b border-white/6 px-3 py-2">
            <span className="text-micro uppercase tracking-[0.24em] text-muted-foreground">Preset drawer</span>
            <span className="text-micro wrap-anywhere text-muted-foreground">{panel.state.patch.name}</span>
        </Row>
        <PresetList panel={panel} presets={presets} />
    </Stack>
);

export const BacteriaPresetRail = ({ panel }: BacteriaPanelSectionProps): ReactElement => {
    const presets = filterPresets(panel.presetQuery, panel.presetCategory);
    return (
        <Stack
            as="aside"
            id={panel.pickerId}
            gap={2}
            aria-label="Bacteria presets"
            className="bacteria-window min-w-0 p-2.5"
            onKeyDown={panel.handlePresetRailKeyDown}
        >
            <SectionHeader
                eyebrow="Presets"
                title="Cultures"
                description="Search the jars, filter the mess, and load a starting organism."
                detail={`${presets.length} shown`}
            />
            <PresetCategoryChips panel={panel} />
            <PresetDrawer panel={panel} presets={presets} />
        </Stack>
    );
};

export const BacteriaMetrics = ({ panel }: BacteriaPanelSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Grid gap={2.5} className="grid-cols-[repeat(auto-fit,minmax(min(100%,6rem),1fr))]">
            <MetricCell label="Input" value={formatValue(state.inputDb, 'dB')} />
            <MetricCell label="Output" value={formatValue(state.outputDb, 'dB')} />
            <MetricCell label="Latency" value={state.latency > 0 ? `${state.latency} smp` : '0 smp'} />
            <MetricCell label="Active band" value={`B${state.activeBand + 1}`} />
        </Grid>
    );
};

export const BacteriaBandMeters = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <BandMeters state={panel.state} />
);

const BacteriaTaskHero = ({ panel }: BacteriaPanelSectionProps): ReactElement => {
    if (panel.task === 'Morph') {
        return <MorphHero panel={panel} />;
    }
    if (panel.task === 'Bands') {
        return <BandsHero panel={panel} />;
    }
    if (panel.task === 'Split') {
        return <SplitHero panel={panel} />;
    }
    if (panel.task === 'Route') {
        return <RouteHero panel={panel} />;
    }
    return <ModHero panel={panel} />;
};

const BacteriaTaskDeck = ({ panel }: BacteriaPanelSectionProps): ReactElement => {
    if (panel.task === 'Morph') {
        return <MorphDeck panel={panel} />;
    }
    if (panel.task === 'Bands') {
        return <BandsDeck panel={panel} />;
    }
    if (panel.task === 'Split') {
        return <SplitDeck panel={panel} />;
    }
    if (panel.task === 'Route') {
        return <RouteDeck panel={panel} />;
    }
    return <ModDeck panel={panel} />;
};

export const BacteriaTaskGrid = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <Grid gap={2.5} className="@[52rem]/bacteria-controls:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <section className="@container/morph bacteria-window min-w-0">
            <BacteriaTaskHero panel={panel} />
        </section>
        <section className="bacteria-window min-w-0">
            <BacteriaTaskDeck panel={panel} />
        </section>
    </Grid>
);
