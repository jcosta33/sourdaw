import {
    type AriaAttributes,
    type CSSProperties,
    type ReactElement,
    type RefObject,
    useState,
    useRef,
    useEffect,
} from 'react';

import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { DawTabStrip, getDawTabId } from '#/components/daw/DawTabStrip';
import { ScrollArea } from '#/components/ui/scroll-area';
import { getPlatformPlugins } from '#/modules/Arrangement/useCases';
import { decodeAudioFile } from '#/modules/AudioEngine/useCases';
import { LibraryBrowser, LibrarySourceBpmDraftsProvider } from '#/modules/SampleLibrary/presentations/views';
import { AUDIO_ACCEPT_ATTRIBUTE, isAudioFile } from '#/utils/audioFileExtensions';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { addBrowserSample } from '../../useCases/addBrowserSample';
import { loadSidebarFavorites } from '../../useCases/sidebar-favorites/load-sidebar-favorites';
import { saveSidebarFavorites } from '../../useCases/sidebar-favorites/save-sidebar-favorites';
import { RailBackBar } from '../components/Sidebar/RailBackBar';
import { useImportedSampleResidency } from '../hooks/useImportedSampleResidency';
import { usePreviewAudio } from '../hooks/usePreviewAudio';
import { useTracks } from '../hooks/useTracks';

import { CrossKindSearchView } from './Sidebar/crossKindSearch/CrossKindSearchView';
import { useCrossKindSearch } from './Sidebar/crossKindSearch/useCrossKindSearch';
import {
    isCrossKindSearchActive,
    shouldShowBackBar,
    useUnifiedBrowserSearch,
} from './Sidebar/crossKindSearch/useUnifiedBrowserSearch';
import { EffectsTab } from './Sidebar/EffectsTab';
import { InstrumentsTab, type InstrumentsTabProps } from './Sidebar/InstrumentsTab';
import { MacrosPanel } from './Sidebar/MacrosPanel';
import { OnlineSampleBrowser } from './Sidebar/OnlineSampleBrowser';
import { ProjectTab } from './Sidebar/ProjectTab';
import { SamplesTab } from './Sidebar/SamplesTab';
import { type SidebarRoute, type SidebarPanelActions } from './Sidebar/SidebarTypes';

export type { SidebarRoute, SidebarPanelActions };

type UserSample = {
    id: string;
    name: string;
    category: string;
    duration: string;
    audioBufferId: string;
    durationSeconds: number;
};

type SidebarProps = {
    style?: CSSProperties;
    /** Device-panel emitters injected by the Workspace composition shell. */
    panelActions?: SidebarPanelActions;
    /** A view the shell was asked to show, reported back once it is. */
    requestedTab?: 'project' | 'macros' | null;
    onRequestedTabShown?: () => void;
};

type SidebarTabId = 'library' | 'instruments' | 'effects';

/** A view asked for from a menu: it takes over the panel without being one of the tabs. */
type SidebarShownView = NonNullable<SidebarProps['requestedTab']>;

/** What the panel's content shows: the shown view, or else the selected tab. */
type SidebarSection = SidebarTabId | SidebarShownView;

type SidebarNavEntry = {
    route: SidebarRoute;
    /** The opener row's data-route-id, which is also the pushed route id; null at a tab root. */
    openedBy: string | null;
};

type SidebarRouteContentProps = {
    section: SidebarSection;
    currentRoute: SidebarRoute;
    openedBy: string | null;
    selectedTrackId: string | null;
    searchQuery: string;
    selectedTrack: InstrumentsTabProps['selectedTrack'];
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    preview: InstrumentsTabProps['preview'];
    filteredPlugins: ReturnType<typeof getPlatformPlugins>;
    pushRoute: (route: SidebarRoute) => void;
    panelActions?: SidebarPanelActions;
    panelRef?: RefObject<HTMLElement | null>;
};

/** User-imported samples only — no placeholder data */
const SAMPLE_LIBRARY: { id: string; name: string; category: string; duration: string }[] = [];

/** Reads a duration as m:ss. */
function formatClockDuration(seconds: number): string {
    const totalSeconds = Math.round(seconds);
    const minutes = Math.floor(totalSeconds / 60);
    const remainder = totalSeconds % 60;
    return `${minutes}:${remainder.toString().padStart(2, '0')}`;
}

const TAB_ITEMS = [
    { id: 'instruments', label: 'Instruments', className: 'flex-[1.35]' },
    { id: 'effects', label: 'Effects' },
    { id: 'library', label: 'Library' },
] as const;

const MAIN_TAB_ID_PREFIX = 'browser-tab';
const LIBRARY_SUB_TAB_ID_PREFIX = 'browser-library-tab';

const LIBRARY_SUB_TAB_ITEMS = [
    { id: 'folders', label: 'Folders' },
    { id: 'mine', label: 'Imported' },
    { id: 'find', label: 'Find' },
] as const;

type LibrarySubTab = 'mine' | 'find' | 'folders';

/**
 * The Folders view and the Imported list fill the panel's height: each scrolls in its own region, with
 * the sample player or the drop hint at the bottom. Those views give the scroll viewport's implicit
 * content wrapper a definite height so the tabpanel keeps the same wrapper while it fills the panel.
 */
function libraryPanelFillsHeight({
    section,
    routeId,
    libSubTab,
}: {
    section: SidebarSection;
    routeId: string;
    libSubTab: LibrarySubTab;
}): boolean {
    return section === 'library' && routeId === 'library' && libSubTab !== 'find';
}

function describeScrollAreaClassName({
    fillsHeight,
    usesInsetLayout,
}: {
    fillsHeight: boolean;
    usesInsetLayout: boolean;
}): string {
    if (fillsHeight) {
        return '-mr-1.5 flex-1 [&>[data-slot=scroll-area-viewport]>div]:h-full';
    }
    return usesInsetLayout ? '-mr-1.5 flex-1' : '-mx-[9px] flex-1';
}

/** A shown view has no tab of its own to name the panel, so its title does. */
function describeBrowserPanelName({
    shownView,
    viewTitle,
    activeTab,
}: {
    shownView: SidebarShownView | null;
    viewTitle: string;
    activeTab: SidebarTabId;
}): Pick<AriaAttributes, 'aria-label' | 'aria-labelledby'> {
    if (shownView) {
        return { 'aria-label': viewTitle };
    }
    return { 'aria-labelledby': getDawTabId(MAIN_TAB_ID_PREFIX, activeTab) };
}

const SidebarRouteContent = ({
    section,
    currentRoute,
    openedBy,
    selectedTrackId,
    searchQuery,
    selectedTrack,
    favorites,
    onToggleFavorite,
    preview,
    filteredPlugins,
    pushRoute,
    panelActions,
    panelRef,
}: SidebarRouteContentProps): ReactElement => (
    <>
        {currentRoute.id.startsWith('instruments') ? (
            <InstrumentsTab
                selectedTrackId={selectedTrackId}
                searchQuery={searchQuery}
                selectedTrack={selectedTrack}
                favorites={favorites}
                onToggleFavorite={onToggleFavorite}
                preview={preview}
                currentRoute={currentRoute}
                openedBy={openedBy}
                pushRoute={pushRoute}
                panelActions={panelActions}
                panelRef={panelRef}
            />
        ) : null}

        {currentRoute.id.startsWith('effects') ? (
            <EffectsTab
                plugins={filteredPlugins}
                selectedTrackId={selectedTrackId}
                searchQuery={searchQuery}
                currentRoute={currentRoute}
                openedBy={openedBy}
                pushRoute={pushRoute}
                panelActions={panelActions}
                favorites={favorites}
                onToggleFavorite={onToggleFavorite}
                preview={preview}
                panelRef={panelRef}
            />
        ) : null}

        {section === 'macros' ? <MacrosPanel /> : null}
        {section === 'project' ? <ProjectTab /> : null}
    </>
);

function focusSearchInputWithoutSelection(input: HTMLInputElement | null): void {
    if (!input) {
        return;
    }
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
}

/** Shows a newly asked-for view during render, so what it was asked from is never painted again. */
const useRequestedTab = (
    requestedTab: SidebarProps['requestedTab'],
    showView: (view: SidebarShownView) => void
): void => {
    const [seenRequest, setSeenRequest] = useState<SidebarProps['requestedTab']>(null);
    if (requestedTab === seenRequest) {
        return;
    }
    setSeenRequest(requestedTab);
    if (requestedTab) {
        showView(requestedTab);
    }
};

const SidebarContent = ({ style, panelActions, requestedTab, onRequestedTabShown }: SidebarProps): ReactElement => {
    const [activeTab, setActiveTab] = useState<SidebarTabId>('instruments');
    const [shownView, setShownView] = useState<SidebarShownView | null>(null);
    const [libSubTab, setLibSubTab] = useState<LibrarySubTab>('folders');
    const [navStacks, setNavStacks] = useState<Record<string, SidebarNavEntry[]>>({
        library: [{ route: { id: 'library', title: 'Library' }, openedBy: null }],
        instruments: [{ route: { id: 'instruments', title: 'Instruments' }, openedBy: null }],
        effects: [{ route: { id: 'effects', title: 'Effects' }, openedBy: null }],
        macros: [{ route: { id: 'macros', title: 'Macros' }, openedBy: null }],
        project: [{ route: { id: 'project', title: 'Project Settings' }, openedBy: null }],
    });

    const section: SidebarSection = shownView ?? activeTab;
    const browserPanelId = `browser-panel-${section}`;
    const currentStack = navStacks[section] ?? [];
    const currentEntry = currentStack[currentStack.length - 1] as SidebarNavEntry;
    const currentRoute = currentEntry.route;
    const currentOpenedBy = currentEntry.openedBy;

    const pushRoute = (route: SidebarRoute) => {
        setNavStacks((prev) => {
            const sectionStack = prev[section] ?? [];
            return { ...prev, [section]: [...sectionStack, { route, openedBy: route.id }] };
        });
    };

    const popRoute = () => {
        setNavStacks((prev) => {
            const stack = prev[section] ?? [];
            if (stack.length > 1) {
                return { ...prev, [section]: stack.slice(0, -1) };
            }
            return prev;
        });
    };

    const { searchQuery, fieldQuery, handleSearchChange, isCrossKindSearching, crossKindQuery } =
        useUnifiedBrowserSearch({
            shownView,
            activeTab,
            libSubTab,
            stackLength: currentStack.length,
        });
    const panelRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);

    const goBack = (fromKeyboard: boolean): void => {
        if (shownView) {
            setShownView(null);
            // Back can leave the screen with the view, and focus must not fall to the body with it.
            panelRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
            return;
        }
        const nextStackLength = currentStack.length - 1;
        const returnsToCrossKindSearch =
            nextStackLength >= 1 &&
            isCrossKindSearchActive({
                shownView,
                isLibraryFolders: activeTab === 'library' && libSubTab === 'folders',
                stackLength: nextStackLength,
                fieldQuery,
            });
        popRoute();
        if (fromKeyboard && returnsToCrossKindSearch) {
            focusSearchInputWithoutSelection(searchInputRef.current);
        }
    };
    // The tabs' content shares one inset, so its rows share both edges; a menu-opened view cancels it.
    const usesInsetLayout = shownView === null;
    const nonFillTabPanelClassName = usesInsetLayout ? 'h-full pr-1.5' : 'h-full pl-1 pr-0.5';
    const [userSamples, setUserSamples] = useState<UserSample[]>([]);
    const [favorites, setFavorites] = useState<Set<string>>(loadSidebarFavorites);
    const { tracks, selectedTrackId } = useTracks();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const preview = usePreviewAudio();
    const importedSampleHold = useImportedSampleResidency();

    useRequestedTab(requestedTab, setShownView);

    useEffect(() => {
        if (!requestedTab) {
            return;
        }
        preview.stop();
        onRequestedTabShown?.();
    }, [requestedTab, preview, onRequestedTabShown]);

    const handleFileImport = async (files: FileList | null) => {
        if (!files) {
            return;
        }
        for (const file of Array.from(files)) {
            const hold = importedSampleHold();
            if (hold === null) {
                break;
            }
            const isAudio = file.type.startsWith('audio/') || isAudioFile(file.name);
            if (!isAudio) {
                continue;
            }

            try {
                const { id: bufferId, buffer } = await decodeAudioFile(file, hold);
                const name = file.name.replace(/\.[^.]+$/, '');
                setUserSamples((prev) => [
                    ...prev,
                    {
                        id: `user-${bufferId}`,
                        name,
                        category: 'Imported',
                        duration: formatClockDuration(buffer.duration),
                        audioBufferId: bufferId,
                        durationSeconds: buffer.duration,
                    },
                ]);
            } catch {
                if (importedSampleHold() === null) {
                    break;
                }
                notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
            }
        }
    };

    const toggleFavorite = (id: string) => {
        setFavorites((prev) => {
            const next = new Set(prev);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            saveSidebarFavorites(next);
            return next;
        });
    };

    const allSamples = [...SAMPLE_LIBRARY, ...userSamples];
    const filteredSamples = allSamples.filter(
        (state) =>
            !searchQuery.trim() ||
            state.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
            state.category.toLowerCase().includes(searchQuery.toLowerCase())
    );

    const filteredPlugins = getPlatformPlugins().filter(
        (param) => !searchQuery.trim() || param.name.toLowerCase().includes(searchQuery.toLowerCase())
    );

    const selectedTrack = tracks.find((track) => track.id === selectedTrackId) ?? null;
    const crossKindSearch = useCrossKindSearch({
        query: crossKindQuery,
        activeTab,
        selectedTrackId,
        selectedTrack,
        userSamples,
        favorites,
        preview,
        panelActions,
    });
    const libraryFillsPanel =
        !isCrossKindSearching &&
        libraryPanelFillsHeight({
            section,
            routeId: currentRoute.id,
            libSubTab,
        });
    const renderLibrarySubTab = (): ReactElement => {
        if (libSubTab === 'folders') {
            return (
                <div className="flex min-h-0 flex-1 flex-col" data-testid="browser-folders-content">
                    <LibraryBrowser preview={preview.library} onAddSample={(sample) => void addBrowserSample(sample)} />
                </div>
            );
        }
        if (libSubTab === 'mine') {
            return (
                <div
                    className="flex min-h-0 flex-1 flex-col"
                    data-testid="browser-imported-content"
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                        event.preventDefault();
                        void handleFileImport(event.dataTransfer.files);
                    }}
                >
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept={AUDIO_ACCEPT_ATTRIBUTE}
                        multiple
                        className="hidden"
                        onChange={(event) => {
                            void handleFileImport(event.target.files);
                            event.target.value = '';
                        }}
                    />
                    <SamplesTab
                        samples={filteredSamples}
                        favorites={favorites}
                        onToggleFavorite={toggleFavorite}
                        onImport={() => fileInputRef.current?.click()}
                        preview={preview}
                    />
                </div>
            );
        }
        return (
            <div data-testid="browser-find-content">
                <OnlineSampleBrowser preview={preview} />
            </div>
        );
    };

    const renderLibraryTab = (): ReactElement | null => {
        if (currentRoute.id !== 'library') {
            return null;
        }
        return (
            <>
                {/* Sub-tabs: Folders | My Samples | Find Samples */}
                <DawTabStrip
                    label="Library sections"
                    idPrefix={LIBRARY_SUB_TAB_ID_PREFIX}
                    activeId={libSubTab}
                    items={LIBRARY_SUB_TAB_ITEMS}
                    onChange={setLibSubTab}
                    className="shrink-0 pb-2 [--daw-tab-strip-arrow-ground:var(--surface-plate-top)]"
                    size="browser"
                    equalWidth
                    placement="nested"
                />
                {renderLibrarySubTab()}
            </>
        );
    };

    const renderPanelContent = (): ReactElement => {
        if (isCrossKindSearching) {
            return (
                <CrossKindSearchView
                    query={fieldQuery}
                    sections={crossKindSearch.sections}
                    activeIndex={crossKindSearch.activeIndex}
                    expandedKinds={crossKindSearch.expandedKinds}
                    selectedTrackName={selectedTrack ? selectedTrack.name : null}
                    selectedTrackKind={selectedTrack ? selectedTrack.kind : null}
                    favorites={favorites}
                    onToggleFavorite={toggleFavorite}
                    preview={preview}
                    instrumentActions={crossKindSearch.instrumentActions}
                    onExpandKind={crossKindSearch.expandKind}
                    onActivateItem={crossKindSearch.activateItem}
                    onToggleSamplePreview={crossKindSearch.toggleSamplePreview}
                    readSamplePeaks={crossKindSearch.readSamplePeaks}
                    isSamplePlaying={crossKindSearch.isSamplePlaying}
                />
            );
        }
        return (
            <>
                {renderLibraryTab()}
                <SidebarRouteContent
                    section={section}
                    currentRoute={currentRoute}
                    openedBy={currentOpenedBy}
                    selectedTrackId={selectedTrackId}
                    searchQuery={searchQuery}
                    selectedTrack={selectedTrack}
                    favorites={favorites}
                    onToggleFavorite={toggleFavorite}
                    preview={preview}
                    filteredPlugins={filteredPlugins}
                    pushRoute={pushRoute}
                    panelActions={panelActions}
                    panelRef={panelRef}
                />
            </>
        );
    };

    const browserPanel = (
        <div
            role="tabpanel"
            id={browserPanelId}
            {...describeBrowserPanelName({ shownView, viewTitle: currentRoute.title, activeTab })}
            data-block-selection-delete={section === 'effects' ? '' : undefined}
            className={libraryFillsPanel ? 'flex h-full min-h-0 flex-col pr-1.5' : nonFillTabPanelClassName}
        >
            {renderPanelContent()}
        </div>
    );
    const scrollAreaClassName = describeScrollAreaClassName({ fillsHeight: libraryFillsPanel, usesInsetLayout });
    const showBackBar = shouldShowBackBar({
        shownView,
        isCrossKindSearching,
        stackLength: currentStack.length,
    });

    return (
        <DawPanelSurface
            ref={panelRef}
            as="aside"
            tone="dock"
            className="contain-strict gap-3 p-[9px]"
            style={style}
            aria-label="Browser panel"
        >
            <DawTabStrip
                label="Browser sections"
                idPrefix={MAIN_TAB_ID_PREFIX}
                activeId={activeTab}
                items={TAB_ITEMS}
                panelId={browserPanelId}
                onChange={(tab) => {
                    preview.stop();
                    setShownView(null);
                    setActiveTab(tab);
                }}
                className="shrink-0 [--daw-tab-strip-arrow-ground:var(--surface-plate-top)]"
                scrollerClassName="w-full py-[3px]"
                size="browser"
                tabClassName="mx-0 my-0 px-0"
                equalWidth
            />
            <DawSearchInput
                ref={searchInputRef}
                value={fieldQuery}
                onChange={handleSearchChange}
                onKeyDown={crossKindSearch.handleSearchKeyDown}
                placeholder="Search"
                aria-label="Search browser"
                data-testid="browser-search"
                data-browser-search=""
                containerClassName="h-[30px] shrink-0 gap-2 px-2.5 py-0 [&_svg]:[stroke-width:1.8px]"
                inputClassName="px-0.5 text-[13px]"
            />
            {showBackBar ? (
                <RailBackBar
                    title={currentRoute.title}
                    onBack={goBack}
                    icon={currentRoute.icon}
                    iconColor={currentRoute.iconColor}
                />
            ) : null}
            <ScrollArea className={scrollAreaClassName}>{browserPanel}</ScrollArea>
        </DawPanelSurface>
    );
};

export const Sidebar = (props: SidebarProps): ReactElement => (
    <LibrarySourceBpmDraftsProvider>
        <SidebarContent {...props} />
    </LibrarySourceBpmDraftsProvider>
);
