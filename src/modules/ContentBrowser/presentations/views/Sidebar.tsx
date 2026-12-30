import { type AriaAttributes, type CSSProperties, type ReactElement, useState, useRef, useEffect } from 'react';

import { X } from 'lucide-react';

import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { DawTabStrip, getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { ScrollArea } from '#/components/ui/scroll-area';
import { useStore } from '#/infra/store/useStore';
import { getPlatformPlugins } from '#/modules/Arrangement/useCases';
import { decodeAudioFile } from '#/modules/AudioEngine/useCases';
import { LibraryBrowser, LibrarySourceBpmDraftsProvider } from '#/modules/SampleLibrary/presentations/views';
import { defaultLibraryState, libraryStore } from '#/modules/SampleLibrary/stores';
import { searchSamples } from '#/modules/SampleLibrary/useCases';
import { AUDIO_ACCEPT_ATTRIBUTE, isAudioFile } from '#/utils/audioFileExtensions';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { addBrowserSample } from '../../useCases/addBrowserSample';
import { loadSidebarFavorites } from '../../useCases/sidebar-favorites/load-sidebar-favorites';
import { saveSidebarFavorites } from '../../useCases/sidebar-favorites/save-sidebar-favorites';
import { RailBackBar } from '../components/Sidebar/RailBackBar';
import { useImportedSampleResidency } from '../hooks/useImportedSampleResidency';
import { usePreviewAudio } from '../hooks/usePreviewAudio';
import { useTracks } from '../hooks/useTracks';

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
    /** Close the browser panel. Owned by Workspace; injected by the composition shell. */
    onClose?: () => void;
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
};

/** User-imported samples only — no placeholder data */
const SAMPLE_LIBRARY: { id: string; name: string; category: string; duration: string }[] = [];

/** Reads a duration as m:ss, the way the library rows do. */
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
 * The empty library state and the Imported list fill the panel's height: the list scrolls in its own
 * region and the drop hint sits at the bottom. Those states give the scroll viewport's implicit
 * content wrapper a definite height so the tabpanel keeps the same wrapper while it fills the panel.
 */
function libraryPanelFillsHeight({
    section,
    routeId,
    libSubTab,
    rootCount,
}: {
    section: SidebarSection;
    routeId: string;
    libSubTab: LibrarySubTab;
    rootCount: number;
}): boolean {
    if (section !== 'library' || routeId !== 'library') {
        return false;
    }
    if (libSubTab === 'mine') {
        return true;
    }
    return libSubTab === 'folders' && rootCount === 0;
}

function describeScrollAreaClassName({
    fillsHeight,
    usesInsetLayout,
}: {
    fillsHeight: boolean;
    usesInsetLayout: boolean;
}): string {
    if (fillsHeight) {
        return '-mx-2.5 flex-1 [&>[data-slot=scroll-area-viewport]>div]:h-full';
    }
    return usesInsetLayout ? '-mr-1.5 flex-1' : '-mx-2.5 flex-1';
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
            />
        ) : null}

        {section === 'macros' ? <MacrosPanel /> : null}
        {section === 'project' ? <ProjectTab /> : null}
    </>
);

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

const SidebarContent = ({
    style,
    onClose,
    panelActions,
    requestedTab,
    onRequestedTabShown,
}: SidebarProps): ReactElement => {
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

    const goBack = (): void => {
        if (shownView) {
            setShownView(null);
            // Back can leave the screen with the view, and focus must not fall to the body with it.
            document.getElementById(getDawTabId(MAIN_TAB_ID_PREFIX, activeTab))?.focus();
            return;
        }
        popRoute();
    };

    const [searchQuery, setSearchQuery] = useState('');
    // Instruments and Effects use the shared inset at rest; the other sections and active
    // searches cancel it to restore their prior content boxes.
    const usesInsetLayout = (section === 'instruments' || section === 'effects') && searchQuery.trim() === '';
    const nonFillTabPanelClassName = usesInsetLayout ? 'h-full pr-1.5' : 'h-full pl-1 pr-0.5';
    // On the Library Folders view the one field drives the library's own search, the store every
    // other writer (the agent's searchSamples action included) also uses.
    const libraryState = useStore(libraryStore, defaultLibraryState);
    const isLibraryFolders = section === 'library' && libSubTab === 'folders';
    const fieldQuery = isLibraryFolders ? libraryState.searchQuery : searchQuery;
    const handleSearchChange = (query: string): void => {
        if (isLibraryFolders) {
            searchSamples(query);
            return;
        }
        setSearchQuery(query);
    };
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
    const libraryFillsPanel = libraryPanelFillsHeight({
        section,
        routeId: currentRoute.id,
        libSubTab,
        rootCount: libraryState.roots.length,
    });
    const renderLibrarySubTab = (): ReactElement => {
        if (libSubTab === 'folders') {
            return (
                <div className="flex h-full min-h-0 flex-col px-1" data-testid="browser-folders-content">
                    <LibraryBrowser preview={preview.library} onAddSample={(sample) => void addBrowserSample(sample)} />
                </div>
            );
        }
        if (libSubTab === 'mine') {
            return (
                <div
                    className="flex min-h-0 flex-1 flex-col px-2"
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
            <div className="px-2" data-testid="browser-find-content">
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
                    className="shrink-0 px-2 pb-2"
                    scrollerClassName="gap-1"
                    size="browser"
                    equalWidth
                    placement="nested"
                />
                {renderLibrarySubTab()}
            </>
        );
    };

    const browserPanel = (
        <div
            role="tabpanel"
            id={browserPanelId}
            {...describeBrowserPanelName({ shownView, viewTitle: currentRoute.title, activeTab })}
            className={libraryFillsPanel ? 'flex h-full min-h-0 flex-col pl-1 pr-0.5' : nonFillTabPanelClassName}
        >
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
            />
        </div>
    );
    const scrollAreaClassName = describeScrollAreaClassName({ fillsHeight: libraryFillsPanel, usesInsetLayout });

    return (
        <Stack
            as="aside"
            shrink={false}
            gap={3}
            className="contain-strict border-r border-border-hairline bg-surface-tray p-2.5 shadow-[inset_-1px_0_0_rgba(255,255,255,0.02)]"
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
                className="shrink-0"
                scrollerClassName="w-full py-[3px]"
                size="browser"
                tabClassName="mx-0 my-0 px-0"
                equalWidth
            />
            <Row gap={1.5} className="shrink-0">
                <DawSearchInput
                    value={fieldQuery}
                    onChange={handleSearchChange}
                    placeholder="Search"
                    aria-label="Search browser"
                    data-testid="browser-search"
                    data-browser-search=""
                    containerClassName="h-[30px] min-w-0 flex-1 gap-2 px-2.5 py-0 [&_svg]:[stroke-width:1.8px]"
                    inputClassName="px-0.5 text-[13px]"
                />
                <Button variant="ghost" size="icon-xs" onClick={onClose} aria-label="Close browser">
                    <X className="size-3.5" aria-hidden="true" />
                </Button>
            </Row>
            {shownView || currentStack.length > 1 ? (
                <RailBackBar
                    title={currentRoute.title}
                    onBack={goBack}
                    icon={currentRoute.icon}
                    iconColor={currentRoute.iconColor}
                />
            ) : null}
            <ScrollArea className={scrollAreaClassName}>{browserPanel}</ScrollArea>
        </Stack>
    );
};

export const Sidebar = (props: SidebarProps): ReactElement => (
    <LibrarySourceBpmDraftsProvider>
        <SidebarContent {...props} />
    </LibrarySourceBpmDraftsProvider>
);
