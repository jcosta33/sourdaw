import { type ReactElement } from 'react';

import { Plus, Star } from 'lucide-react';

import { DawBrowserRow } from '#/components/daw/DawBrowserRow';

import { type SoundPresetCategory } from '../../../../models/SoundPresetViewTypes';
import { BrowserRouteBody } from '../../../components/Sidebar/BrowserRouteBody';
import { EmptyState } from '../../../components/Sidebar/EmptyState';
import { RouteGroup } from '../../../components/Sidebar/RouteGroup';
import { SearchSummary } from '../../../components/Sidebar/SearchSummary';
import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { type SidebarRoute } from '../SidebarTypes';

import {
    buildInstrumentCategoryRoute,
    countCategoryPresets,
    getCategoriesWithPresets,
    getInstrumentCategoryMeta,
    getPremiumMatches,
    selectCategoryPresets,
    type InstrumentCatalog,
} from './catalog';
import { InstrumentPresetRows } from './InstrumentPresetRows';
import { PremiumInstrumentCards } from './premiumInstrumentCards';
import { QuietActionRow } from './QuietActionRow';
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
    const { catalog, actions } = view;
    const premiumMatches = getPremiumMatches(catalog.query, catalog.crumbsSupported);
    const allResults = [...catalog.soundPresets, ...catalog.filteredUser];
    const totalCount = allResults.length + premiumMatches.length;

    return (
        <BrowserRouteBody>
            <SearchSummary count={totalCount} query={catalog.query} />
            {totalCount > 0 ? (
                <>
                    {premiumMatches.length > 0 ? (
                        <div className="flex flex-col gap-[7px]">
                            <PremiumInstrumentCards ids={premiumMatches} actions={actions.addPremiumInstrument} />
                        </div>
                    ) : null}
                    {allResults.length > 0 ? <InstrumentPresetRows presets={allResults} view={view} /> : null}
                </>
            ) : (
                <EmptyState message="No instruments found." />
            )}
        </BrowserRouteBody>
    );
}

export function InstrumentsCategoryView({ view, slug }: { view: InstrumentsViewProps; slug: string }): ReactElement {
    const { catalog } = view;
    const renderPresets = selectCategoryPresets(catalog.soundPresets, catalog.filteredUser, slug);

    return (
        <BrowserRouteBody>
            {renderPresets.length > 0 ? (
                <InstrumentPresetRows presets={renderPresets} view={view} hideCategory={slug !== 'user'} />
            ) : (
                <EmptyState message="No presets in this category." />
            )}
        </BrowserRouteBody>
    );
}

function GrainCategoryRow({
    category,
    count,
    pushRoute,
}: {
    category: SoundPresetCategory;
    count: number;
    pushRoute: (route: SidebarRoute) => void;
}): ReactElement {
    const meta = getInstrumentCategoryMeta(category);
    const route = buildInstrumentCategoryRoute(category);
    return (
        <DawBrowserRow
            icon={meta.icon}
            label={meta.label}
            description={meta.subtitle}
            count={count}
            routeId={route.id}
            onClick={() => pushRoute(route)}
        />
    );
}

function MyPresetsRow({ count, pushRoute }: { count: number; pushRoute: (route: SidebarRoute) => void }): ReactElement {
    return (
        <DawBrowserRow
            icon={Star}
            label="My Presets"
            description={`${count} saved`}
            count={count}
            routeId="instruments-user"
            hasTooltip={false}
            onClick={() => pushRoute({ id: 'instruments-user', title: 'My Presets' })}
        />
    );
}

export function InstrumentsRootView({ view }: { view: InstrumentsViewProps }): ReactElement {
    const { catalog, selectedTrack, pushRoute, actions } = view;
    const rootPremiumIds = getPremiumMatches('', catalog.crumbsSupported);
    const categoriesWithPresets = getCategoriesWithPresets(catalog.soundPresets);
    return (
        <BrowserRouteBody>
            <div className="flex flex-col gap-[7px]">
                <RouteGroup heading="Play Dough" tone="play-dough" cardGapClassName="gap-[7px]">
                    <PremiumInstrumentCards ids={rootPremiumIds} actions={actions.addPremiumInstrument} />
                </RouteGroup>
                <div className="flex flex-col">
                    <RouteGroup heading="Standard Grain" tone="plain" className="pt-[11px]">
                        {categoriesWithPresets.map((category) => (
                            <GrainCategoryRow
                                key={category}
                                category={category}
                                count={countCategoryPresets(catalog.soundPresets, category)}
                                pushRoute={pushRoute}
                            />
                        ))}
                        <MyPresetsRow count={catalog.filteredUser.length} pushRoute={pushRoute} />
                    </RouteGroup>
                    <SavePresetForm selectedTrack={selectedTrack} saveForm={actions.saveForm} />
                    <QuietActionRow
                        icon={Plus}
                        label="Add Blank MIDI Track"
                        description="Add a blank MIDI track with a default synthesizer"
                        onClick={actions.addBlankMidiTrack}
                    />
                </div>
            </div>
        </BrowserRouteBody>
    );
}
