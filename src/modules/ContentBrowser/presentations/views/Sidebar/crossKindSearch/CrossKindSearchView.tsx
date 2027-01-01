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
import {
    type PresetRowControlsProps,
    type SearchPresetControl,
    type SearchPresetMenuOwner,
    SearchResultRow,
    SearchSampleRow,
    ShowAllButton,
} from './SearchResultRows';
import { type CrossKindPreviewHandle } from './useCrossKindSearch';

type SampleSearchItem = Extract<CrossKindSearchItem, { kind: 'library-sample' | 'user-sample' }>;
type PresetSearchItem = Extract<CrossKindSearchItem, { kind: 'instrument-preset' | 'fx-preset' }>;
type PresetOpener = { button: HTMLButtonElement | null; control: SearchPresetControl };
type SavedPresetMenuState = { preset: SoundPreset; x: number; y: number; control: SearchPresetControl };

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

function findPressedOpener(target: EventTarget): PresetOpener {
    const button = target instanceof Element ? target.closest('button') : null;
    const control = button?.closest('[data-preset-control]')?.getAttribute('data-preset-control');
    if (control === 'preview' || control === 'favorite') {
        return { button, control };
    }
    return { button: null, control: 'row' };
}

function focusOpener(presetId: string, opener: PresetOpener): void {
    if (opener.button) {
        opener.button.focus();
        return;
    }
    focusPresetRow(presetId);
}

function findUserPresetNeighbour(
    sections: readonly CrossKindSearchSection[],
    expandedKinds: ReadonlySet<SearchKind>,
    presetId: string
): string | null {
    const userPresetIds: string[] = [];
    for (const { visibleItems } of indexVisibleSections(sections, expandedKinds)) {
        for (const entry of visibleItems) {
            if (entry.kind === 'instrument-preset' && !entry.preset.isFactory) {
                userPresetIds.push(entry.preset.id);
            }
        }
    }
    const currentIdx = userPresetIds.indexOf(presetId);
    return userPresetIds[currentIdx + 1] ?? userPresetIds[currentIdx - 1] ?? null;
}

type PresetControlServices = {
    favorites: ReadonlySet<string>;
    onToggleFavorite: (id: string) => void;
    preview: CrossKindPreviewHandle;
};

function readPresetControlServices(props: {
    favorites?: ReadonlySet<string>;
    onToggleFavorite?: (id: string) => void;
    preview?: CrossKindPreviewHandle;
}): PresetControlServices | null {
    if (!props.favorites || !props.onToggleFavorite || !props.preview) {
        return null;
    }
    return {
        favorites: props.favorites,
        onToggleFavorite: props.onToggleFavorite,
        preview: props.preview,
    };
}

function SavedSearchPresetMenu({
    id,
    menu,
    services,
    instrumentActions,
    onDelete,
    onClose,
}: {
    id: string;
    menu: SavedPresetMenuState;
    services: PresetControlServices;
    instrumentActions: InstrumentPresetActions;
    onDelete: (preset: SoundPreset) => void;
    onClose: () => void;
}): ReactElement {
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);
    const { favorites, onToggleFavorite, preview } = services;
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
    selectedTrackKind?: string | null;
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
    selectedTrackKind: string | null;
    menu: SavedPresetMenuState | null;
    menuId: string;
    presetServices: PresetControlServices | null;
    hasUserPresetMenu: boolean;
    onActivateItem: (item: CrossKindSearchItem) => void;
    onToggleSamplePreview: (item: SampleSearchItem) => void;
    readSamplePeaks: (item: SampleSearchItem) => readonly number[] | undefined;
    isSamplePlaying: (item: SampleSearchItem) => boolean;
    onOpenMenu: (preset: SoundPreset, x: number, y: number, opener: PresetOpener) => void;
    onAskDelete: (preset: SoundPreset, opener: PresetOpener) => void;
};

function buildPresetControls(
    presetId: string,
    services: PresetControlServices | null
): PresetRowControlsProps | undefined {
    if (!services) {
        return undefined;
    }
    return {
        isPlaying: services.preview.playingId === presetId,
        isFavorite: services.favorites.has(presetId),
        onPlayPreview: () => services.preview.play(presetId, { kind: 'preset', presetId }),
        onStopPreview: services.preview.stop,
        onToggleFavorite: () => services.onToggleFavorite(presetId),
    };
}

function handlePresetKeyDown(
    event: KeyboardEvent<HTMLElement>,
    preset: SoundPreset,
    canModifyUserPreset: boolean,
    context: SearchRowContext
): void {
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        event.stopPropagation();
        if (canModifyUserPreset && isPlainFirstPress(event)) {
            context.onAskDelete(preset, findPressedOpener(event.target));
        }
        return;
    }
    if (canModifyUserPreset && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        context.onOpenMenu(preset, rect.left, rect.bottom, findPressedOpener(event.target));
    }
}

function renderPresetRow(item: PresetSearchItem, isActive: boolean, context: SearchRowContext): ReactElement {
    const preset = item.preset;
    const canModifyUserPreset = item.kind === 'instrument-preset' && !preset.isFactory && context.hasUserPresetMenu;
    const presetControls = buildPresetControls(preset.id, context.presetServices);
    let menuOwner: SearchPresetMenuOwner | undefined;
    if (canModifyUserPreset && context.menu?.preset.id === preset.id) {
        menuOwner = { control: context.menu.control, menuId: context.menuId };
    }

    return (
        <SearchResultRow
            key={item.id}
            item={item}
            query={context.query}
            isActive={isActive}
            selectedTrackName={context.selectedTrackName}
            selectedTrackKind={context.selectedTrackKind}
            onActivate={() => context.onActivateItem(item)}
            presetControls={presetControls}
            menuOwner={menuOwner}
            onContextMenu={(event) => {
                if (!canModifyUserPreset) {
                    return;
                }
                event.preventDefault();
                context.onOpenMenu(preset, event.clientX, event.clientY, findPressedOpener(event.target));
            }}
            onKeyDown={(event) => handlePresetKeyDown(event, preset, canModifyUserPreset, context)}
        />
    );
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
    if (item.kind === 'instrument-preset' || item.kind === 'fx-preset') {
        return renderPresetRow(item, isActive, context);
    }
    return (
        <SearchResultRow
            key={item.id}
            item={item}
            query={context.query}
            isActive={isActive}
            selectedTrackName={context.selectedTrackName}
            selectedTrackKind={context.selectedTrackKind}
            onActivate={() => context.onActivateItem(item)}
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

function buildSearchRowContext({
    props,
    menu,
    menuId,
    presetServices,
    setMenu,
    onAskDelete,
}: {
    props: CrossKindSearchViewProps;
    menu: SavedPresetMenuState | null;
    menuId: string;
    presetServices: PresetControlServices | null;
    setMenu: (next: SavedPresetMenuState | null) => void;
    onAskDelete: (preset: SoundPreset, opener: PresetOpener) => void;
}): SearchRowContext {
    return {
        query: props.query,
        activeIndex: props.activeIndex,
        selectedTrackName: props.selectedTrackName,
        selectedTrackKind: props.selectedTrackKind ?? null,
        menu,
        menuId,
        presetServices,
        hasUserPresetMenu: presetServices !== null && props.instrumentActions !== undefined,
        onActivateItem: props.onActivateItem,
        onToggleSamplePreview: props.onToggleSamplePreview,
        readSamplePeaks: props.readSamplePeaks,
        isSamplePlaying: props.isSamplePlaying,
        onOpenMenu: (preset, x, y, opener) => {
            focusOpener(preset.id, opener);
            setMenu({ preset, x, y, control: opener.control });
        },
        onAskDelete,
    };
}

export function CrossKindSearchView(props: CrossKindSearchViewProps): ReactElement {
    const {
        query,
        sections,
        activeIndex,
        expandedKinds,
        favorites,
        onToggleFavorite,
        preview,
        instrumentActions,
        onExpandKind,
    } = props;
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

    const presetServices = readPresetControlServices({ favorites, onToggleFavorite, preview });
    const askToDelete = (preset: SoundPreset, opener: PresetOpener): void => {
        if (!instrumentActions) {
            return;
        }
        focusOpener(preset.id, opener);
        instrumentActions.requestPresetDeletion(preset, findUserPresetNeighbour(sections, expandedKinds, preset.id));
    };
    const rowContext = buildSearchRowContext({
        props,
        menu,
        menuId,
        presetServices,
        setMenu,
        onAskDelete: askToDelete,
    });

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
            {menu && presetServices && instrumentActions ? (
                <SavedSearchPresetMenu
                    id={menuId}
                    menu={menu}
                    services={presetServices}
                    instrumentActions={instrumentActions}
                    onDelete={(preset) => askToDelete(preset, { button: null, control: menu.control })}
                    onClose={() => setMenu(null)}
                />
            ) : null}
        </div>
    );
}
