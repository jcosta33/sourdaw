import { type ReactElement, type ReactNode } from 'react';

import { Plus, Star } from 'lucide-react';

import { cn } from '#/utils/Styles/cn';

import { type SoundPresetCategory } from '../../../../models/SoundPresetViewTypes';
import { BrowserRouteBody } from '../../../components/Sidebar/BrowserRouteBody';
import { EmptyState } from '../../../components/Sidebar/EmptyState';
import { PresetItem } from '../../../components/Sidebar/PresetItem';
import { SearchSummary } from '../../../components/Sidebar/SearchSummary';
import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { NavCard } from '../effectsTabHelpers';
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

/** A heading over its rows. Headings draw no rule; the gap alone sets the group apart. */
function RouteGroup({
    heading,
    headingClassName,
    cardGapClassName,
    children,
}: {
    heading: string;
    headingClassName: string;
    cardGapClassName: string;
    children: ReactNode;
}): ReactElement {
    return (
        <div className="flex flex-col gap-[7px]">
            <div className={cn('px-1 pt-0.5 pb-[3px] text-[11px] leading-[1.3] tracking-[0.01em]', headingClassName)}>
                {heading}
            </div>
            <div className={cn('flex flex-col', cardGapClassName)}>{children}</div>
        </div>
    );
}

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
            onClick={() => pushRoute(buildInstrumentCategoryRoute(category))}
        />
    );
}

function MyPresetsRow({ count, pushRoute }: { count: number; pushRoute: (route: SidebarRoute) => void }): ReactElement {
    return (
        <NavCard
            icon={Star}
            label="My Presets"
            description={`${count} saved`}
            count={count}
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
                <RouteGroup
                    heading="Play Dough"
                    headingClassName="text-[var(--color-browser-heading-play-dough)]"
                    cardGapClassName="gap-[7px]"
                >
                    <PremiumInstrumentCards ids={rootPremiumIds} actions={actions.addPremiumInstrument} />
                </RouteGroup>
                <RouteGroup
                    heading="Standard Grain"
                    headingClassName="pt-[13px] text-[var(--color-browser-row-meta)]"
                    cardGapClassName="gap-[5px]"
                >
                    {categoriesWithPresets.map((category) => (
                        <GrainCategoryCard
                            key={category}
                            category={category}
                            count={countCategoryPresets(catalog.soundPresets, category)}
                            pushRoute={pushRoute}
                        />
                    ))}
                    <MyPresetsRow count={catalog.filteredUser.length} pushRoute={pushRoute} />
                </RouteGroup>
                <div className="flex flex-col gap-[5px]">
                    <SavePresetForm selectedTrack={selectedTrack} saveForm={actions.saveForm} />
                    <QuietActionRow
                        icon={Plus}
                        label="Add Blank MIDI Track"
                        title="Add a blank MIDI track with a default synthesizer"
                        onClick={actions.addBlankMidiTrack}
                    />
                </div>
            </div>
        </BrowserRouteBody>
    );
}
