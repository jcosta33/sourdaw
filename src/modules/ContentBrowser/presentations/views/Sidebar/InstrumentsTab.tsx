import { type ReactElement, type RefObject } from 'react';

import { getFactoryPresets, getUserPresets } from '#/modules/Arrangement/useCases';

import { type PreviewHandle } from '../../hooks/usePreviewAudio';

import { deriveInstrumentCatalog, getInstrumentCategorySlug, isInstrumentsRootRoute } from './instrumentsTab/catalog';
import {
    InstrumentsCategoryView,
    InstrumentsRootView,
    InstrumentsSearchView,
    type InstrumentsViewProps,
} from './instrumentsTab/InstrumentsTabViews';
import { type SelectedInstrumentTrack, useInstrumentPresetActions } from './instrumentsTab/useInstrumentPresetActions';
import { type SidebarPanelActions, type SidebarRoute } from './SidebarTypes';
import { useRouteReturnFocus } from './useRouteReturnFocus';

export type InstrumentsTabProps = {
    selectedTrackId: string | null;
    searchQuery: string;
    selectedTrack: SelectedInstrumentTrack | null;
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    preview: PreviewHandle;
    currentRoute: SidebarRoute;
    /** Durable opener row id from the browser's per-tab route stack. */
    openedBy?: string | null;
    pushRoute: (route: SidebarRoute) => void;
    panelActions?: SidebarPanelActions;
    panelRef?: RefObject<HTMLElement | null>;
};

export const InstrumentsTab = ({
    selectedTrackId,
    searchQuery,
    selectedTrack,
    favorites,
    onToggleFavorite,
    preview,
    currentRoute,
    openedBy,
    pushRoute,
    panelActions,
    panelRef,
}: InstrumentsTabProps): ReactElement => {
    const actions = useInstrumentPresetActions({ selectedTrackId, selectedTrack, panelActions, preview });
    const openRoute = useRouteReturnFocus({ currentRoute, rootRouteId: 'instruments', pushRoute, openedBy, panelRef });
    const factoryPresets = getFactoryPresets();
    const userPresets = getUserPresets();
    const catalog = deriveInstrumentCatalog(factoryPresets, userPresets, searchQuery, actions.userPresetsVersion);
    const view: InstrumentsViewProps = {
        catalog,
        selectedTrackId,
        selectedTrack,
        favorites,
        onToggleFavorite,
        preview,
        pushRoute: openRoute,
        actions,
    };

    if (isInstrumentsRootRoute(currentRoute.id)) {
        if (catalog.query) {
            return <InstrumentsSearchView view={view} />;
        }
        return <InstrumentsRootView view={view} />;
    }
    const slug = getInstrumentCategorySlug(currentRoute.id);
    if (slug !== null) {
        return <InstrumentsCategoryView view={view} slug={slug} />;
    }
    return <InstrumentsRootView view={view} />;
};
