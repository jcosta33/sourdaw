import { type KeyboardEvent, type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { DawBrowserGroupTitle } from '#/components/daw/DawBrowserGroupTitle';
import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type SoundPresetView as SoundPreset } from '../../../../models/SoundPresetViewTypes';
import { BrowserRouteBody } from '../../../components/Sidebar/BrowserRouteBody';
import { EmptyState } from '../../../components/Sidebar/EmptyState';
import { type InstrumentPresetActions } from '../instrumentsTab/useInstrumentPresetActions';

import {
    DEFAULT_VISIBLE_PER_KIND,
    type CrossKindSearchItem,
    type CrossKindSearchSection,
    type SearchKind,
} from './buildSearchSections';
import { SearchResultRow, SearchSampleRow, ShowAllButton } from './SearchResultRows';
import { type CrossKindPreviewHandle } from './useCrossKindSearch';

type SampleSearchItem = Extract<CrossKindSearchItem, { kind: 'library-sample' | 'user-sample' }>;
type SavedPresetMenuState = { preset: SoundPreset; x: number; y: number };

type IndexedSection = {
    section: CrossKindSearchSection;
    visibleItems: CrossKindSearchItem[];
    startIndex: number;
};

function indexVisibleSections(
    sections: readonly CrossKindSearchSection[],
    expandedKinds: ReadonlySet<SearchKind>
): IndexedSection[] {
    const indexed: IndexedSection[] = [];
    let cursor = 0;
    for (const section of sections) {
        let visibleItems = section.items;
        if (!expandedKinds.has(section.kind)) {
            visibleItems = section.items.slice(0, DEFAULT_VISIBLE_PER_KIND);
        }
        indexed.push({ section, visibleItems, startIndex: cursor });
        cursor += visibleItems.length;
    }
    return indexed;
}

function isPlainFirstPress({ repeat, metaKey, ctrlKey, altKey, shiftKey }: KeyboardEvent): boolean {
    return !(repeat || metaKey || ctrlKey || altKey || shiftKey);
}

function focusPresetRow(presetId: string): void {
    document.querySelector<HTMLElement>(`[data-preset-row="${presetId}"]`)?.focus();
}

function findUserPresetNeighbour(sections: readonly CrossKindSearchSection[], presetId: string): string | null {
    const userPresetIds: string[] = [];
    for (const section of sections) {
        for (const entry of section.items) {
            if (entry.kind === 'instrument-preset' && !entry.preset.isFactory) {
                userPresetIds.push(entry.preset.id);
            }
        }
    }
    const currentIdx = userPresetIds.indexOf(presetId);
    return userPresetIds[currentIdx + 1] ?? userPresetIds[currentIdx - 1] ?? null;
}

type PresetMenuServices = {
    favorites: ReadonlySet<string>;
    onToggleFavorite: (id: string) => void;
    preview: CrossKindPreviewHandle;
    instrumentActions: InstrumentPresetActions;
};

function readMenuServices(props: {
    favorites?: ReadonlySet<string>;
    onToggleFavorite?: (id: string) => void;
    preview?: CrossKindPreviewHandle;
    instrumentActions?: InstrumentPresetActions;
}): PresetMenuServices | null {
    if (!props.favorites || !props.onToggleFavorite || !props.preview || !props.instrumentActions) {
        return null;
    }
    return {
        favorites: props.favorites,
        onToggleFavorite: props.onToggleFavorite,
        preview: props.preview,
        instrumentActions: props.instrumentActions,
    };
}

function SavedSearchPresetMenu({
    id,
    menu,
    services,
    onDelete,
    onClose,
}: {
    id: string;
    menu: SavedPresetMenuState;
    services: PresetMenuServices;
    onDelete: (preset: SoundPreset) => void;
    onClose: () => void;
}): ReactElement {
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);
    const { favorites, onToggleFavorite, preview, instrumentActions } = services;
    const { preset, x, y } = menu;
    const isPlaying = preview.playingId === preset.id;

    const run = (command: () => void): void => {
        onClose();
        command();
    };

    const togglePreview = (): void => {
        if (isPlaying) {
            preview.stop();
            return;
        }
        preview.play(preset.id, { kind: 'preset', presetId: preset.id });
    };

    return (
        <DawContextMenuSurface
            ref={menuRef}
            id={id}
            aria-label={`${preset.name} actions`}
            x={x}
            y={y}
            yClampOffset={130}
            onClose={onClose}
            onContextMenu={(event) => event.preventDefault()}
        >
            <DawMenuButton role="menuitem" onClick={() => run(() => instrumentActions.handlePresetClick(preset))}>
                Load
            </DawMenuButton>
            <DawMenuButton role="menuitem" onClick={() => run(togglePreview)}>
                {isPlaying ? 'Stop preview' : 'Preview'}
            </DawMenuButton>
            <DawMenuButton role="menuitem" onClick={() => run(() => onToggleFavorite(preset.id))}>
                {favorites.has(preset.id) ? 'Remove from favorites' : 'Add to favorites'}
            </DawMenuButton>
            <DawMenuSeparator />
            <DawMenuButton role="menuitem" tone="danger" onClick={() => run(() => onDelete(preset))}>
                Delete
            </DawMenuButton>
        </DawContextMenuSurface>
    );
}

export type CrossKindSearchViewProps = {
    query: string;
    sections: readonly CrossKindSearchSection[];
    activeIndex: number;
    expandedKinds: ReadonlySet<SearchKind>;
    selectedTrackName: string | null;
    favorites?: ReadonlySet<string>;
    onToggleFavorite?: (id: string) => void;
    preview?: CrossKindPreviewHandle;
    instrumentActions?: InstrumentPresetActions;
    onExpandKind: (kind: SearchKind) => void;
    onActivateItem: (item: CrossKindSearchItem) => void;
    onToggleSamplePreview: (item: SampleSearchItem) => void;
    readSamplePeaks: (item: SampleSearchItem) => readonly number[] | undefined;
    isSamplePlaying: (item: SampleSearchItem) => boolean;
};

type SearchRowContext = {
    query: string;
    activeIndex: number;
    selectedTrackName: string | null;
    menuPresetId: string | null;
    menuId: string;
    hasUserPresetMenu: boolean;
    onActivateItem: (item: CrossKindSearchItem) => void;
    onToggleSamplePreview: (item: SampleSearchItem) => void;
    readSamplePeaks: (item: SampleSearchItem) => readonly number[] | undefined;
    isSamplePlaying: (item: SampleSearchItem) => boolean;
    onOpenMenu: (preset: SoundPreset, x: number, y: number) => void;
    onAskDelete: (preset: SoundPreset) => void;
};

function handleUserPresetKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    preset: SoundPreset,
    context: SearchRowContext
): void {
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        event.stopPropagation();
        if (isPlainFirstPress(event)) {
            context.onAskDelete(preset);
        }
        return;
    }
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        context.onOpenMenu(preset, rect.left, rect.bottom);
    }
}

function renderSectionRow(item: CrossKindSearchItem, flatIndex: number, context: SearchRowContext): ReactElement {
    const isActive = flatIndex === context.activeIndex;
    if (item.kind === 'library-sample' || item.kind === 'user-sample') {
        return (
            <SearchSampleRow
                key={item.id}
                item={item}
                query={context.query}
                isActive={isActive}
                isPlaying={context.isSamplePlaying(item)}
                peaks={context.readSamplePeaks(item)}
                onActivate={() => context.onActivateItem(item)}
                onTogglePreview={() => context.onToggleSamplePreview(item)}
            />
        );
    }
    const isUserPreset = item.kind === 'instrument-preset' && !item.preset.isFactory && context.hasUserPresetMenu;
    if (!isUserPreset) {
        return (
            <SearchResultRow
                key={item.id}
                item={item}
                query={context.query}
                isActive={isActive}
                selectedTrackName={context.selectedTrackName}
                onActivate={() => context.onActivateItem(item)}
            />
        );
    }
    const preset = item.preset;
    const isMenuOpen = context.menuPresetId === preset.id;
    return (
        <SearchResultRow
            key={item.id}
            item={item}
            query={context.query}
            isActive={isActive}
            selectedTrackName={context.selectedTrackName}
            onActivate={() => context.onActivateItem(item)}
            menuControlsId={isMenuOpen ? context.menuId : undefined}
            isMenuExpanded={isMenuOpen}
            onContextMenu={(event) => {
                event.preventDefault();
                context.onOpenMenu(preset, event.clientX, event.clientY);
            }}
            onKeyDown={(event) => handleUserPresetKeyDown(event, preset, context)}
        />
    );
}

function scrollActiveResultIntoView(container: HTMLDivElement | null): void {
    const activeElement = container?.querySelector<HTMLElement>('[data-active="true"]');
    if (!activeElement) {
        return;
    }
    if (typeof activeElement.scrollIntoView === 'function') {
        activeElement.scrollIntoView({ block: 'nearest' });
    }
}

function SearchSectionGroup({
    indexed,
    sectionIndex,
    isExpanded,
    rowContext,
    onExpandKind,
}: {
    indexed: IndexedSection;
    sectionIndex: number;
    isExpanded: boolean;
    rowContext: SearchRowContext;
    onExpandKind: (kind: SearchKind) => void;
}): ReactElement {
    const { section, visibleItems, startIndex } = indexed;
    const showExpandButton = section.totalCount > DEFAULT_VISIBLE_PER_KIND && !isExpanded;

    return (
        <div
            role="group"
            aria-label={section.heading}
            className={sectionIndex > 0 ? 'mt-2 flex flex-col' : 'flex flex-col'}
        >
            <DawBrowserGroupTitle tone="plain" count={section.totalCount}>
                {section.heading}
            </DawBrowserGroupTitle>
            {visibleItems.map((item, itemIndex) => renderSectionRow(item, startIndex + itemIndex, rowContext))}
            {showExpandButton ? (
                <ShowAllButton count={section.totalCount} onClick={() => onExpandKind(section.kind)} />
            ) : null}
        </div>
    );
}

export function CrossKindSearchView({
    query,
    sections,
    activeIndex,
    expandedKinds,
    selectedTrackName,
    favorites,
    onToggleFavorite,
    preview,
    instrumentActions,
    onExpandKind,
    onActivateItem,
    onToggleSamplePreview,
    readSamplePeaks,
    isSamplePlaying,
}: CrossKindSearchViewProps): ReactElement {
    const containerRef = useRef<HTMLDivElement>(null);
    const [menu, setMenu] = useState<SavedPresetMenuState | null>(null);
    const menuId = useId();

    useEffect(() => {
        scrollActiveResultIntoView(containerRef.current);
    }, [activeIndex, query]);

    if (sections.length === 0) {
        return (
            <BrowserRouteBody>
                <EmptyState message={`No results for "${query.trim()}".`} />
            </BrowserRouteBody>
        );
    }

    const menuServices = readMenuServices({ favorites, onToggleFavorite, preview, instrumentActions });
    const askToDelete = (preset: SoundPreset): void => {
        if (!menuServices) {
            return;
        }
        focusPresetRow(preset.id);
        menuServices.instrumentActions.requestPresetDeletion(preset, findUserPresetNeighbour(sections, preset.id));
    };

    const rowContext: SearchRowContext = {
        query,
        activeIndex,
        selectedTrackName,
        menuPresetId: menu?.preset.id ?? null,
        menuId,
        hasUserPresetMenu: menuServices !== null,
        onActivateItem,
        onToggleSamplePreview,
        readSamplePeaks,
        isSamplePlaying,
        onOpenMenu: (preset, x, y) => {
            focusPresetRow(preset.id);
            setMenu({ preset, x, y });
        },
        onAskDelete: askToDelete,
    };

    return (
        <div ref={containerRef}>
            <BrowserRouteBody>
                {indexVisibleSections(sections, expandedKinds).map((indexed, sectionIndex) => (
                    <SearchSectionGroup
                        key={indexed.section.kind}
                        indexed={indexed}
                        sectionIndex={sectionIndex}
                        isExpanded={expandedKinds.has(indexed.section.kind)}
                        rowContext={rowContext}
                        onExpandKind={onExpandKind}
                    />
                ))}
            </BrowserRouteBody>
            {menu && menuServices ? (
                <SavedSearchPresetMenu
                    id={menuId}
                    menu={menu}
                    services={menuServices}
                    onDelete={askToDelete}
                    onClose={() => setMenu(null)}
                />
            ) : null}
        </div>
    );
}
