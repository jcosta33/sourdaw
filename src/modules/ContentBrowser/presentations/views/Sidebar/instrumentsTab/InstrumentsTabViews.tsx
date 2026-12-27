import { Fragment, type ReactElement } from 'react';

import { DawPickerRow } from '#/components/daw/DawPickerRow';

import { type SoundPresetView as SoundPreset, type SoundPresetCategory } from '../../../../models/SoundPresetViewTypes';
import {
    BrowserRouteBody,
    BrowserRouteFooter,
    BrowserRouteSection,
} from '../../../components/Sidebar/BrowserRouteBody';
import { EmptyState } from '../../../components/Sidebar/EmptyState';
import { PresetItem } from '../../../components/Sidebar/PresetItem';
import { SearchSummary } from '../../../components/Sidebar/SearchSummary';
import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { NavCard } from '../effectsTabHelpers';
import { type SidebarRoute } from '../SidebarTypes';

import {
    INSTRUMENT_GROUPS,
    buildInstrumentCategoryRoute,
    countCategoryPresets,
    getCategoriesWithPresets,
    getInstrumentCategoryMeta,
    getPremiumMatches,
    selectCategoryPresets,
    type InstrumentCatalog,
    type InstrumentGroup,
} from './catalog';
import { PremiumInstrumentCards } from './premiumInstrumentCards';
import { SavePresetForm } from './SavePresetForm';
import { type InstrumentPresetActions, type SelectedInstrumentTrack } from './useInstrumentPresetActions';

export type InstrumentsViewProps = {
    catalog: InstrumentCatalog;
    selectedTrackId: string | null;
    selectedTrack: SelectedInstrumentTrack | null;
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    preview: PreviewHandle;
    pushRoute: (route: SidebarRoute) => void;
    actions: InstrumentPresetActions;
};

export function InstrumentsSearchView({ view }: { view: InstrumentsViewProps }): ReactElement {
    const { catalog, selectedTrackId, favorites, onToggleFavorite, preview, actions } = view;
    const premiumMatches = getPremiumMatches(catalog.query, catalog.crumbsSupported);
    const allResults = [...catalog.soundPresets, ...catalog.filteredUser];
    const totalCount = allResults.length + premiumMatches.length;

    return (
        <BrowserRouteBody>
            <SearchSummary count={totalCount} query={catalog.query} />
            {totalCount > 0 ? (
                <>
                    <PremiumInstrumentCards ids={premiumMatches} actions={actions.addPremiumInstrument} />
                    {allResults.map((preset) => (
                        <PresetItem
                            key={preset.id}
                            preset={preset}
                            selectedTrackId={selectedTrackId}
                            favorites={favorites}
                            onToggleFavorite={onToggleFavorite}
                            onClick={() => actions.handlePresetClick(preset)}
                            preview={preview}
                        />
                    ))}
                </>
            ) : (
                <EmptyState message="No instruments found." />
            )}
        </BrowserRouteBody>
    );
}

export function InstrumentsCategoryView({ view, slug }: { view: InstrumentsViewProps; slug: string }): ReactElement {
    const { catalog, selectedTrackId, favorites, onToggleFavorite, preview, actions } = view;
    const renderPresets = selectCategoryPresets(catalog.soundPresets, catalog.filteredUser, slug);
    const isUserCategory = slug === 'user';

    return (
        <BrowserRouteBody>
            {renderPresets.length > 0 ? (
                renderPresets.map((preset) => (
                    <PresetItem
                        key={preset.id}
                        preset={preset}
                        selectedTrackId={selectedTrackId}
                        favorites={favorites}
                        onToggleFavorite={onToggleFavorite}
                        onClick={() => actions.handlePresetClick(preset)}
                        onContextMenu={(event) => {
                            if (isUserCategory) {
                                event.preventDefault();
                                actions.deleteUserPreset(preset.id);
                            }
                        }}
                        preview={preview}
                        hideCategory
                    />
                ))
            ) : (
                <EmptyState message="No presets in this category." />
            )}
        </BrowserRouteBody>
    );
}

type StandardGrainSectionProps = {
    soundPresets: SoundPreset[];
    pushRoute: (route: SidebarRoute) => void;
};

type StandardGrainGroupProps = StandardGrainSectionProps & {
    group: InstrumentGroup;
    categoriesWithPresets: SoundPresetCategory[];
};

function GrainCategoryCard({
    category,
    count,
    pushRoute,
}: {
    category: SoundPresetCategory;
    count: number;
    pushRoute: (route: SidebarRoute) => void;
}): ReactElement {
    const meta = getInstrumentCategoryMeta(category);
    return (
        <NavCard
            icon={meta.icon}
            label={meta.label}
            description={meta.subtitle}
            count={count}
            color={meta.color}
            onClick={() => pushRoute(buildInstrumentCategoryRoute(category))}
        />
    );
}

function StandardGrainGroup({
    group,
    soundPresets,
    categoriesWithPresets,
    pushRoute,
}: StandardGrainGroupProps): ReactElement | null {
    const groupCategories = group.categories.filter((category) => categoriesWithPresets.includes(category));
    if (groupCategories.length === 0) {
        return null;
    }
    return (
        <Fragment>
            {groupCategories.map((category) => (
                <GrainCategoryCard
                    key={category}
                    category={category}
                    count={countCategoryPresets(soundPresets, category)}
                    pushRoute={pushRoute}
                />
            ))}
        </Fragment>
    );
}

function StandardGrainSection({ soundPresets, pushRoute }: StandardGrainSectionProps): ReactElement {
    const categoriesWithPresets = getCategoriesWithPresets(soundPresets);
    return (
        <BrowserRouteSection
            label="Standard grain"
            labelClassName="font-bold text-[var(--color-accent-cyan)]"
            lineClassName="bg-[var(--color-accent-cyan)]/15"
        >
            {INSTRUMENT_GROUPS.map((group) => (
                <StandardGrainGroup
                    key={group.label}
                    group={group}
                    soundPresets={soundPresets}
                    categoriesWithPresets={categoriesWithPresets}
                    pushRoute={pushRoute}
                />
            ))}
        </BrowserRouteSection>
    );
}

export function InstrumentsRootView({ view }: { view: InstrumentsViewProps }): ReactElement {
    const { catalog, selectedTrack, pushRoute, actions } = view;
    const rootPremiumIds = getPremiumMatches('', catalog.crumbsSupported);
    return (
        <BrowserRouteBody>
            <BrowserRouteSection
                label="Play Dough"
                labelClassName="font-bold text-[var(--color-accent-orange)]"
                lineClassName="bg-[var(--color-accent-orange)]/15"
            >
                <PremiumInstrumentCards ids={rootPremiumIds} actions={actions.addPremiumInstrument} />
            </BrowserRouteSection>
            <StandardGrainSection soundPresets={catalog.soundPresets} pushRoute={pushRoute} />
            <SavePresetForm
                userPresetsCount={catalog.filteredUser.length}
                selectedTrack={selectedTrack}
                saveForm={actions.saveForm}
                pushRoute={pushRoute}
            />
            <BrowserRouteFooter>
                <DawPickerRow
                    compact
                    className="px-2 py-1.5"
                    heading="+ Add blank MIDI track"
                    description="Create a plain track with the default synth"
                    onClick={actions.addBlankMidiTrack}
                    title="Add a blank MIDI track with a default synthesizer"
                />
            </BrowserRouteFooter>
        </BrowserRouteBody>
    );
}
