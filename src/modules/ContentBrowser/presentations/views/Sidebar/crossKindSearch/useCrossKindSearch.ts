import { type KeyboardEvent, useEffect, useRef, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import {
    compileLoadPresetActions,
    getFactoryPresets,
    getPlatformPlugins,
    getUserPresets,
} from '#/modules/Arrangement/useCases';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultLibraryState, libraryStore, type LibraryState } from '#/modules/SampleLibrary/stores';
import {
    ensureFactorySampleBuffer,
    readNativeLibrarySampleFile,
    searchSamples,
} from '#/modules/SampleLibrary/useCases';
import {
    defaultTransportState,
    readTempoAtBeat,
    tempoMapStore,
    type TempoMapStoreState,
    transportStore,
} from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';
import { readSampleOutline, type SampleOutline } from '#/utils/sampleOutline';

import { addBrowserSample } from '../../../../useCases/addBrowserSample';
import { executePresetLoad } from '../../../../useCases/executePresetLoad';
import { type SampleItem } from '../../../components/Sidebar/sidebarConstants';
import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { addDeviceThroughAction } from '../effectsTabHelpers';
import {
    type InstrumentPresetActions,
    type SelectedInstrumentTrack,
    useInstrumentPresetActions,
} from '../instrumentsTab/useInstrumentPresetActions';
import { type SidebarPanelActions } from '../SidebarTypes';

import {
    type BrowserSearchTab,
    type CrossKindSearchItem,
    type CrossKindSearchSection,
    type SearchKind,
    buildSearchSections,
    getVisibleSearchItems,
} from './buildSearchSections';

export type CrossKindPreviewHandle = PreviewHandle & {
    library?: { auditioned: SampleOutline | null };
};

type LibraryRoot = LibraryState['roots'][number];
type LibrarySample = LibraryState['samples'][number];
type SampleSearchItem = Extract<CrossKindSearchItem, { kind: 'library-sample' | 'user-sample' }>;

const EMPTY_TEMPO_MAP: TempoMapStoreState = { changes: [] };
const IME_COMPOSITION_KEY_CODE = 229;
const SONG_START_BEAT = 0;
const FALLBACK_TONE_HZ = 261.63;
const FALLBACK_TONE_SECONDS = 0.5;

const PREMIUM_EFFECT_OPENERS: Record<string, (actions: SidebarPanelActions, id: string) => void> = {
    proof: (actions, id) => actions.showProof(id),
    gluten: (actions, id) => actions.showGluten(id),
    crust: (actions, id) => actions.showCrust(id),
    'dutch-oven': (actions, id) => actions.showDutchOven(id),
    'native-scoring': (actions, id) => actions.showScoring(id),
    grinder: (actions, id) => actions.showDevice('grinder', id),
    bacteria: (actions, id) => actions.showBacteria(id),
};

function revealPremiumEffectPanel(deviceType: string, deviceId: string, panelActions?: SidebarPanelActions): void {
    if (!panelActions) {
        return;
    }
    const opener = PREMIUM_EFFECT_OPENERS[deviceType];
    if (opener) {
        opener(panelActions, deviceId);
        return;
    }
    panelActions.revealDevice(deviceId);
}

function activateFxPreset(presetId: string, selectedTrackId: string | null): void {
    const planInput: { presetId: string; trackId?: string } = { presetId };
    if (selectedTrackId) {
        planInput.trackId = selectedTrackId;
    }
    const plan = compileLoadPresetActions(planInput);
    if (!plan) {
        notifyUser('Preset cannot be applied to the current track.', 'error');
        return;
    }
    void executePresetLoad(plan).catch((error: unknown) => {
        logger.warn('executePresetLoad failed for FX preset:', error);
        notifyUser('Preset project changes require runtime retry or repair.', 'error');
    });
}

function activateExternalPlugin(pluginId: string, selectedTrackId: string | null): void {
    const payload: { pluginId: string; trackId?: string } = { pluginId };
    if (selectedTrackId) {
        payload.trackId = selectedTrackId;
    }
    void executeUserAppAction({ type: 'loadExternalPlugin', payload });
}

function activateEffectDevice({
    deviceId,
    isPremium,
    selectedTrackId,
    panelActions,
}: {
    deviceId: string;
    isPremium: boolean;
    selectedTrackId: string | null;
    panelActions?: SidebarPanelActions;
}): void {
    addDeviceThroughAction(selectedTrackId, deviceId, (addedId) => {
        if (addedId === null) {
            return;
        }
        if (isPremium) {
            revealPremiumEffectPanel(deviceId, addedId, panelActions);
            return;
        }
        panelActions?.revealDevice(addedId);
    });
}

type ActivateItemContext = {
    selectedTrackId: string | null;
    panelActions?: SidebarPanelActions;
    instrumentActions: InstrumentPresetActions;
};

function activateSearchItem(item: CrossKindSearchItem, context: ActivateItemContext): void {
    const { selectedTrackId, panelActions, instrumentActions } = context;
    switch (item.kind) {
        case 'premium-instrument':
            instrumentActions.addPremiumInstrument[item.instrumentId]();
            return;
        case 'instrument-preset':
            instrumentActions.handlePresetClick(item.preset);
            return;
        case 'effect-device':
            activateEffectDevice({
                deviceId: item.deviceId,
                isPremium: item.isPremium,
                selectedTrackId,
                panelActions,
            });
            return;
        case 'midi-effect':
            addDeviceThroughAction(selectedTrackId, item.deviceId, (deviceId) => {
                if (deviceId !== null) {
                    panelActions?.showYeast(deviceId);
                }
            });
            return;
        case 'fx-preset':
            activateFxPreset(item.preset.id, selectedTrackId);
            return;
        case 'external-plugin':
            activateExternalPlugin(item.pluginId, selectedTrackId);
            return;
        case 'library-sample':
            void addBrowserSample(item.sample);
            return;
        case 'user-sample':
            void addBrowserSample({
                id: item.sample.id,
                name: item.sample.name,
                audioBufferId: item.sample.audioBufferId,
                durationSeconds: item.sample.durationSeconds,
            });
    }
}

async function readBrowserHandleFile(root: LibraryRoot, relativePath: string): Promise<File | null> {
    if (!root.handle) {
        return null;
    }
    const parts = relativePath.split('/');
    const fileName = parts.pop();
    if (fileName === undefined) {
        return null;
    }
    let dir = root.handle;
    for (const part of parts) {
        dir = await dir.getDirectoryHandle(part);
    }
    const fileHandle = await dir.getFileHandle(fileName);
    return fileHandle.getFile();
}

async function resolveLibrarySampleFile(root: LibraryRoot, sample: LibrarySample): Promise<File | null> {
    if (getPlatformCapabilities().hasNativePlugins && root.provider === 'desktop' && root.rootRef !== '') {
        return readNativeLibrarySampleFile({
            rootPath: root.rootRef,
            relativePath: sample.relativePath,
            fallbackName: sample.displayName,
        });
    }
    if (root.handle) {
        return readBrowserHandleFile(root, sample.relativePath);
    }
    return null;
}

async function startLibrarySamplePreview({
    sample,
    roots,
    preview,
    isCurrent,
}: {
    sample: LibrarySample;
    roots: readonly LibraryRoot[];
    preview: PreviewHandle;
    isCurrent: () => boolean;
}): Promise<void> {
    const cached = getCachedAudioBuffer({ bufferId: sample.id });
    if (cached) {
        preview.play(sample.id, cached);
        return;
    }
    const root = roots.find((candidate) => candidate.id === sample.libraryRootId);
    if (!root) {
        return;
    }
    if (root.id === FACTORY_LIBRARY_ROOT_ID) {
        const result = await ensureFactorySampleBuffer({ sampleId: sample.id });
        if (isCurrent() && result.status === 'resolved') {
            preview.play(sample.id, result.buffer);
        }
        return;
    }
    const file = await resolveLibrarySampleFile(root, sample);
    if (isCurrent() && file) {
        await preview.playFile(sample.id, file);
    }
}

function playUserSamplePreview(sample: SampleItem, preview: PreviewHandle): void {
    let buffer: AudioBuffer | undefined;
    if (sample.audioBufferId) {
        buffer = getCachedAudioBuffer({ bufferId: sample.audioBufferId });
    }
    if (buffer) {
        preview.play(sample.id, buffer);
        return;
    }
    preview.playTone(sample.id, FALLBACK_TONE_HZ, FALLBACK_TONE_SECONDS);
}

function collectSampleBufferIds(items: readonly CrossKindSearchItem[]): string[] {
    const ids: string[] = [];
    for (const item of items) {
        if (item.kind === 'library-sample') {
            ids.push(item.sample.id);
        } else if (item.kind === 'user-sample' && item.sample.audioBufferId) {
            ids.push(item.sample.audioBufferId);
        }
    }
    return ids;
}

function useSearchSamplePeaks(
    visibleItems: readonly CrossKindSearchItem[],
    auditioned: SampleOutline | null | undefined
): Record<string, readonly number[]> {
    const [peaksByBufferId, setPeaksByBufferId] = useState<Record<string, readonly number[]>>({});
    const startedIdsRef = useRef(new Set<string>());
    const bufferIdsKey = collectSampleBufferIds(visibleItems).join('|');

    useEffect(() => {
        if (bufferIdsKey.length === 0) {
            return undefined;
        }
        const controller = new AbortController();
        const unfinishedIds = new Set<string>();
        async function loadOutline(bufferId: string, buffer: AudioBuffer): Promise<void> {
            try {
                const outline = await readSampleOutline(bufferId, buffer, controller.signal);
                if (outline && !controller.signal.aborted) {
                    setPeaksByBufferId((prev) => ({ ...prev, [bufferId]: outline.peaks }));
                    return;
                }
                startedIdsRef.current.delete(bufferId);
            } catch (error: unknown) {
                startedIdsRef.current.delete(bufferId);
                logger.warn('Could not read sample search outline:', error);
            } finally {
                unfinishedIds.delete(bufferId);
            }
        }
        for (const bufferId of bufferIdsKey.split('|')) {
            if (auditioned?.id === bufferId || startedIdsRef.current.has(bufferId)) {
                continue;
            }
            const buffer = getCachedAudioBuffer({ bufferId });
            if (!buffer) {
                continue;
            }
            startedIdsRef.current.add(bufferId);
            unfinishedIds.add(bufferId);
            void loadOutline(bufferId, buffer);
        }
        return () => {
            controller.abort();
            for (const id of unfinishedIds) {
                startedIdsRef.current.delete(id);
            }
        };
    }, [bufferIdsKey, auditioned?.id]);

    return peaksByBufferId;
}

function handleSearchInputKeyDown({
    event,
    visibleItems,
    activeIndex,
    setActiveIndex,
    activateItem,
}: {
    event: KeyboardEvent<HTMLInputElement>;
    visibleItems: readonly CrossKindSearchItem[];
    activeIndex: number;
    setActiveIndex: (updater: (current: number) => number) => void;
    activateItem: (item: CrossKindSearchItem) => void;
}): void {
    if (event.key === 'ArrowDown') {
        if (visibleItems.length > 0) {
            event.preventDefault();
            setActiveIndex((current) => Math.min(current + 1, visibleItems.length - 1));
        }
        return;
    }
    if (event.key === 'ArrowUp') {
        if (visibleItems.length > 0) {
            event.preventDefault();
            setActiveIndex((current) => Math.max(current - 1, 0));
        }
        return;
    }
    if (event.key === 'Enter') {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === IME_COMPOSITION_KEY_CODE) {
            return;
        }
        const activeItem = visibleItems[activeIndex];
        if (activeItem) {
            event.preventDefault();
            activateItem(activeItem);
        }
    }
}

export type UseCrossKindSearchInput = {
    query: string;
    activeTab: BrowserSearchTab;
    selectedTrackId: string | null;
    selectedTrack: SelectedInstrumentTrack | null;
    userSamples: readonly SampleItem[];
    favorites: ReadonlySet<string>;
    preview: CrossKindPreviewHandle;
    panelActions?: SidebarPanelActions;
};

export type CrossKindSearchController = {
    sections: CrossKindSearchSection[];
    visibleItems: CrossKindSearchItem[];
    activeIndex: number;
    expandedKinds: ReadonlySet<SearchKind>;
    expandKind: (kind: SearchKind) => void;
    handleSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
    activateItem: (item: CrossKindSearchItem) => void;
    toggleSamplePreview: (item: SampleSearchItem) => void;
    readSamplePeaks: (item: SampleSearchItem) => readonly number[] | undefined;
    isSamplePlaying: (item: SampleSearchItem) => boolean;
    instrumentActions: InstrumentPresetActions;
};

function toggleSearchSamplePreview({
    item,
    roots,
    preview,
    isCurrent,
}: {
    item: SampleSearchItem;
    roots: readonly LibraryRoot[];
    preview: PreviewHandle;
    isCurrent: () => boolean;
}): void {
    if (preview.playingId === item.sample.id) {
        preview.stop();
        return;
    }
    if (item.kind === 'user-sample') {
        playUserSamplePreview(item.sample, preview);
        return;
    }
    void startLibrarySamplePreview({
        sample: item.sample,
        roots,
        preview,
        isCurrent,
    }).catch((error: unknown) => {
        logger.warn('Sample search preview failed:', error);
    });
}

function readSampleSearchPeaks({
    item,
    auditioned,
    peaksByBufferId,
}: {
    item: SampleSearchItem;
    auditioned: SampleOutline | null | undefined;
    peaksByBufferId: Record<string, readonly number[]>;
}): readonly number[] | undefined {
    const bufferId = item.kind === 'library-sample' ? item.sample.id : item.sample.audioBufferId;
    if (!bufferId) {
        return undefined;
    }
    return auditioned?.id === bufferId ? auditioned.peaks : peaksByBufferId[bufferId];
}

function useSearchNavigationState(query: string, activeTab: BrowserSearchTab) {
    const [activeIndex, setActiveIndex] = useState(0);
    const [expandedKinds, setExpandedKinds] = useState<Set<SearchKind>>(() => new Set());
    const [prevQuery, setPrevQuery] = useState(query);
    const [prevTab, setPrevTab] = useState(activeTab);

    if (query !== prevQuery) {
        setPrevQuery(query);
        setActiveIndex(0);
        setExpandedKinds(new Set());
    } else if (activeTab !== prevTab) {
        setPrevTab(activeTab);
        setActiveIndex(0);
    }

    return {
        activeIndex,
        setActiveIndex,
        expandedKinds,
        expandKind: (kind: SearchKind) => setExpandedKinds((prev) => new Set(prev).add(kind)),
    };
}

export function useCrossKindSearch({
    query,
    activeTab,
    selectedTrackId,
    selectedTrack,
    userSamples,
    favorites,
    preview,
    panelActions,
}: UseCrossKindSearchInput): CrossKindSearchController {
    const libraryState = useStore(libraryStore, defaultLibraryState);
    const pluginScanState = useStore(pluginScanStore, defaultPluginScanState);
    const projectState = useStore(projectStore, defaultProjectStoreState);
    const tempoMapState = useStore(tempoMapStore, EMPTY_TEMPO_MAP);
    const transportState = useStore(transportStore, defaultTransportState);
    const instrumentActions = useInstrumentPresetActions({ selectedTrackId, selectedTrack, panelActions, preview });
    const { activeIndex, setActiveIndex, expandedKinds, expandKind } = useSearchNavigationState(query, activeTab);
    const previewRequestRef = useRef(0);

    const songTempo = readTempoAtBeat({
        beat: SONG_START_BEAT,
        clock: { changes: tempoMapState.changes, tempo: transportState.tempo },
    });
    const sections = buildSearchSections({
        query,
        activeTab,
        factoryPresets: getFactoryPresets(),
        userPresets: getUserPresets(),
        platformPlugins: getPlatformPlugins(),
        scannedPlugins: pluginScanState.scannedPlugins,
        hasNativePlugins: getPlatformCapabilities().hasNativePlugins,
        librarySamples: libraryState.samples,
        userSamples,
        favorites,
        songTempo,
        songKey: { keyRoot: projectState.keyRoot, scaleName: projectState.scaleName },
    });

    const visibleItems = getVisibleSearchItems(sections, expandedKinds);
    const clampedActiveIndex = visibleItems.length === 0 ? 0 : Math.min(activeIndex, visibleItems.length - 1);
    const auditioned = preview.library?.auditioned;
    const peaksByBufferId = useSearchSamplePeaks(visibleItems, auditioned);
    const activateItem = (item: CrossKindSearchItem): void => {
        activateSearchItem(item, { selectedTrackId, panelActions, instrumentActions });
    };

    return {
        sections,
        visibleItems,
        activeIndex: clampedActiveIndex,
        expandedKinds,
        expandKind,
        handleSearchKeyDown: (event) =>
            handleSearchInputKeyDown({
                event,
                visibleItems,
                activeIndex: clampedActiveIndex,
                setActiveIndex,
                activateItem,
            }),
        activateItem,
        toggleSamplePreview: (item) => {
            previewRequestRef.current += 1;
            const requestId = previewRequestRef.current;
            toggleSearchSamplePreview({
                item,
                roots: libraryState.roots,
                preview,
                isCurrent: () => previewRequestRef.current === requestId,
            });
        },
        readSamplePeaks: (item) => readSampleSearchPeaks({ item, auditioned, peaksByBufferId }),
        isSamplePlaying: (item) => preview.playingId === item.sample.id,
        instrumentActions,
    };
}

export function useUnifiedBrowserSearch({
    shownView,
    activeTab,
    libSubTab,
}: {
    shownView: 'project' | 'macros' | null;
    activeTab: BrowserSearchTab;
    libSubTab: 'mine' | 'find' | 'folders';
}): {
    searchQuery: string;
    fieldQuery: string;
    handleSearchChange: (query: string) => void;
    isCrossKindSearching: boolean;
    crossKindQuery: string;
} {
    const [searchQuery, setSearchQuery] = useState('');
    const [viewSearchQuery, setViewSearchQuery] = useState('');
    const libraryState = useStore(libraryStore, defaultLibraryState);
    const [seenLibraryQuery, setSeenLibraryQuery] = useState(libraryState.searchQuery);
    const isLibraryFolders = shownView === null && activeTab === 'library' && libSubTab === 'folders';

    if (libraryState.searchQuery !== seenLibraryQuery) {
        setSeenLibraryQuery(libraryState.searchQuery);
        if (isLibraryFolders) {
            setSearchQuery(libraryState.searchQuery);
        }
    }

    const fieldQuery = shownView ? viewSearchQuery : searchQuery;
    const handleSearchChange = (query: string): void => {
        if (shownView) {
            setViewSearchQuery(query);
            return;
        }
        setSearchQuery(query);
        if (isLibraryFolders) {
            searchSamples(query);
        }
    };

    const isCrossKindSearching = shownView === null && fieldQuery.trim().length > 0;
    const crossKindQuery = isCrossKindSearching ? fieldQuery : '';
    return { searchQuery, fieldQuery, handleSearchChange, isCrossKindSearching, crossKindQuery };
}

export function shouldShowBackBar({
    shownView,
    isCrossKindSearching,
    stackLength,
}: {
    shownView: 'project' | 'macros' | null;
    isCrossKindSearching: boolean;
    stackLength: number;
}): boolean {
    if (shownView !== null) {
        return true;
    }
    return !isCrossKindSearching && stackLength > 1;
}
