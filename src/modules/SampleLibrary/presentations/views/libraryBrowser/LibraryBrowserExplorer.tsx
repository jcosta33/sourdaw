import { type ReactElement, type RefObject, useRef, useState } from 'react';

import { Stack } from '#/components/layout';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { type SampleDragTiming } from '#/utils/sampleDragTiming';

import { type Bpm, type SampleRecord } from '../../../models/LibraryTypes';
import { type SongFitReader } from '../../../models/SampleSongFit';
import { setFavoritesOnly, setSearchQuery, type LibraryState } from '../../../stores/libraryStore';
import { canConnectFolder } from '../../../useCases/connectFolder/canConnectFolder';
import { connectFolder } from '../../../useCases/connectFolder/connectFolder';
import { findSimilarSamples } from '../../../useCases/findSimilarSamples';
import { isNativeSampleLibraryRuntimeAvailable } from '../../../useCases/isNativeSampleLibraryRuntimeAvailable';
import { toggleFavorite } from '../../../useCases/toggleFavorite';
import { LibraryBrowserToolbar } from '../../components/LibraryBrowserToolbar';
import { SampleRow } from '../../components/SampleRow';
import { type LibraryPreview } from '../libraryPreviewTypes';
import { admitSamplePlacementTiming, startSampleDrag } from '../startSampleDrag';

import { buildFileCountIndex, deriveVisibleLibraryEntries, type VisibleLibraryEntries } from './catalog';
import {
    EmptyLibrary,
    LibraryCrumbTitle,
    LibraryFoldersList,
    LibraryRootsSection,
    LibraryScanProgress,
    LibrarySamplesHeader,
    SpatialMapSection,
    LibraryStatusLine,
} from './LibraryBrowserSections';
import { LibraryPlayerSection } from './LibraryPlayerSection';
import { useLibraryBrowserPreview, type LibraryBrowserPreviewController } from './useLibraryBrowserPreview';
import { useLibraryPick } from './useLibraryPick';
import { useSampleWaveform } from './useSampleWaveform';
import { useSongFitReader } from './useSongFit';

export type AddSamplePlacement = (sample: {
    id: string;
    name: string;
    path: string;
    libraryRootId: string;
    timing: SampleDragTiming;
}) => void;

type LibraryBrowserExplorerProps = {
    state: LibraryState;
    preview: LibraryPreview;
    onAddSample?: AddSamplePlacement;
};

function handleFindSimilarSample(sample: SampleRecord): void {
    const result = findSimilarSamples(sample.id);
    if (result.status === 'unavailable') {
        notifyUser(`Similarity analysis is not available for "${sample.displayName}" yet.`, 'warning');
        return;
    }
    if (result.sampleIds.length === 0) {
        notifyUser(`No similar samples found for "${sample.displayName}".`, 'info');
        return;
    }
    setSearchQuery(`similar:${sample.id}`);
}

function createAddToTrackHandler(
    sample: SampleRecord,
    syncToProjectTempo: boolean,
    readSourceBpm: (sample: SampleRecord | undefined) => Bpm | undefined,
    onAddSample?: AddSamplePlacement
): (() => void) | undefined {
    if (!onAddSample) {
        return undefined;
    }
    return () => {
        const timing = admitSamplePlacementTiming(syncToProjectTempo, readSourceBpm(sample));
        if (timing === null) {
            return;
        }
        onAddSample({
            id: sample.id,
            name: sample.displayName,
            path: sample.relativePath,
            libraryRootId: sample.libraryRootId,
            timing,
        });
    };
}

type LibrarySampleListProps = {
    shownFiles: SampleRecord[];
    listCursor: number;
    playerSampleId: string | undefined;
    listRef: RefObject<HTMLDivElement | null>;
    setActiveIndex: (index: number) => void;
    previewController: LibraryBrowserPreviewController;
    syncToProjectTempo: boolean;
    showBrowserDecodeWarnings: boolean;
    onAddSample?: AddSamplePlacement;
};

type LibrarySampleRowProps = {
    sample: SampleRecord;
    index: number;
    listCursor: number;
    playerSampleId: string | undefined;
    syncToProjectTempo: boolean;
    showBrowserDecodeWarnings: boolean;
    previewController: LibraryBrowserPreviewController;
    setActiveIndex: (index: number) => void;
    onAddSample?: AddSamplePlacement;
    onKeyDown: (event: React.KeyboardEvent) => void;
    readSongFit: SongFitReader;
};

function LibrarySampleRow({
    sample,
    index,
    listCursor,
    playerSampleId,
    syncToProjectTempo,
    showBrowserDecodeWarnings,
    previewController,
    setActiveIndex,
    onAddSample,
    onKeyDown,
    readSongFit,
}: LibrarySampleRowProps): ReactElement {
    const { peaks, peaksRequest } = useSampleWaveform(sample);
    const handleClick = (): void => {
        setActiveIndex(index);
        if (previewController.isAuditioning(sample.id)) {
            previewController.handleStopPreview();
            return;
        }
        void previewController.playSample(sample);
    };
    return (
        <SampleRow
            sample={sample}
            songFit={readSongFit(sample.analysis)}
            peaks={peaks}
            peaksRequest={peaksRequest}
            isPlaying={previewController.isAuditioning(sample.id)}
            isShownInPlayer={sample.id === playerSampleId}
            sourceBpmStatus={previewController.sourceBpmStatus(sample)}
            onFocus={index === listCursor ? undefined : () => setActiveIndex(index)}
            actionTabIndex={index === listCursor ? undefined : -1}
            showBrowserDecodeWarnings={showBrowserDecodeWarnings}
            tabIndex={index === listCursor ? 0 : -1}
            onKeyDown={onKeyDown}
            onPlay={() => {
                void previewController.playSample(sample);
            }}
            onStop={previewController.handleStopPreview}
            onToggleFavorite={() => {
                void toggleFavorite(sample.id);
            }}
            onFindSimilar={() => handleFindSimilarSample(sample)}
            onAddToTrack={createAddToTrackHandler(
                sample,
                syncToProjectTempo,
                previewController.readSourceBpm,
                onAddSample
            )}
            onDragStart={(event) => {
                startSampleDrag(event, sample, syncToProjectTempo, previewController.readSourceBpm(sample));
            }}
            onClick={handleClick}
        />
    );
}

function LibrarySampleList({
    shownFiles,
    listCursor,
    playerSampleId,
    listRef,
    setActiveIndex,
    previewController,
    syncToProjectTempo,
    showBrowserDecodeWarnings,
    onAddSample,
}: LibrarySampleListProps): ReactElement {
    const readSongFit = useSongFitReader();
    const moveListFocus = (next: number): void => {
        const clamped = Math.max(0, Math.min(shownFiles.length - 1, next));
        setActiveIndex(clamped);
        const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
        options?.[clamped]?.focus();
    };
    const handleOptionKeyDown =
        (index: number) =>
        (event: React.KeyboardEvent): void => {
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                moveListFocus(index + 1);
                return;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                moveListFocus(index - 1);
                return;
            }
            if (event.key === 'Home') {
                event.preventDefault();
                moveListFocus(0);
                return;
            }
            if (event.key === 'End') {
                event.preventDefault();
                moveListFocus(shownFiles.length - 1);
            }
        };

    return (
        <div ref={listRef} role="listbox" aria-label="Samples" aria-orientation="vertical">
            {shownFiles.map((sample, index) => (
                <LibrarySampleRow
                    key={sample.id}
                    sample={sample}
                    index={index}
                    listCursor={listCursor}
                    playerSampleId={playerSampleId}
                    syncToProjectTempo={syncToProjectTempo}
                    showBrowserDecodeWarnings={showBrowserDecodeWarnings}
                    previewController={previewController}
                    setActiveIndex={setActiveIndex}
                    onAddSample={onAddSample}
                    onKeyDown={handleOptionKeyDown(index)}
                    readSongFit={readSongFit}
                />
            ))}
        </div>
    );
}

type ActiveLibraryPanelProps = {
    rootSamples: SampleRecord[];
    visible: VisibleLibraryEntries;
    shownFiles: SampleRecord[];
    fileCountIndex: Map<string, number>;
    listCursor: number;
    playerSample: SampleRecord | undefined;
    searchQuery: string;
    /** True inside a folder with no search: the folder's own "Samples" header replaces the status line. */
    folderView: boolean;
    showMap: boolean;
    showBrowserDecodeWarnings: boolean;
    preview: LibraryPreview;
    previewController: LibraryBrowserPreviewController;
    listRef: RefObject<HTMLDivElement | null>;
    setActiveIndex: (index: number) => void;
    onPickSample: (sample: SampleRecord) => void;
    onAddSample?: AddSamplePlacement;
};

function ActiveLibraryPanel({
    rootSamples,
    visible,
    shownFiles,
    fileCountIndex,
    listCursor,
    playerSample,
    searchQuery,
    folderView,
    showMap,
    showBrowserDecodeWarnings,
    preview,
    previewController,
    listRef,
    setActiveIndex,
    onPickSample,
    onAddSample,
}: ActiveLibraryPanelProps): ReactElement {
    const showsSamplesHeader = folderView && !visible.holdsFoldersOnly;

    return (
        // In a short window the list keeps two rows and the whole column scrolls, so the player stays reachable.
        <Stack grow className="overflow-y-auto">
            <div className="min-h-22 flex-1 overflow-x-hidden overflow-y-auto">
                {showMap ? (
                    <SpatialMapSection
                        rootSamples={rootSamples}
                        onPlaySample={(sample) => {
                            void previewController.playSample(sample);
                        }}
                    />
                ) : null}
                {folderView ? null : (
                    <LibraryStatusLine
                        searchQuery={searchQuery}
                        fileCount={visible.files.length}
                        subfolderCount={visible.subfolders.length}
                    />
                )}
                <LibraryFoldersList subfolders={visible.subfolders} fileCountIndex={fileCountIndex} />
                {showsSamplesHeader ? <LibrarySamplesHeader fileCount={visible.files.length} /> : null}
                <LibrarySampleList
                    shownFiles={shownFiles}
                    listCursor={listCursor}
                    playerSampleId={playerSample?.id}
                    listRef={listRef}
                    setActiveIndex={setActiveIndex}
                    previewController={previewController}
                    syncToProjectTempo={previewController.syncToProjectTempo}
                    showBrowserDecodeWarnings={showBrowserDecodeWarnings}
                    onAddSample={onAddSample}
                />
                {visible.files.length > 500 ? (
                    <div className="text-center py-2 text-[9px] text-muted-foreground/50">
                        Showing first 500 of {visible.files.length} files
                    </div>
                ) : null}
            </div>
            {playerSample ? (
                <LibraryPlayerSection
                    preview={preview}
                    previewController={previewController}
                    sample={playerSample}
                    onPick={onPickSample}
                />
            ) : null}
        </Stack>
    );
}

export function LibraryBrowserExplorer({ state, preview, onAddSample }: LibraryBrowserExplorerProps): ReactElement {
    // The visible rows derive from the current library snapshot and the
    // preview controller, not from values the compiler can see change.
    'use no memo';
    const [showMap, setShowMap] = useState(false);
    const listRef = useRef<HTMLDivElement>(null);

    const { roots, samples, currentFolder, searchQuery, favoritesOnly, scanning, scanProgress, activeRootId } = state;
    const activeRoot = roots.find((root) => root.id === activeRootId);
    const rootSamples = activeRootId ? samples.filter((sample) => sample.libraryRootId === activeRootId) : [];
    const visible = deriveVisibleLibraryEntries({ rootSamples, currentFolder, searchQuery, favoritesOnly });
    const shownFiles = visible.files.slice(0, 500);
    const { listCursor, playerSample, moveCursor, pickSample } = useLibraryPick({ samples, shownFiles });
    const nativeRuntimeAvailable = isNativeSampleLibraryRuntimeAvailable();
    const previewController = useLibraryBrowserPreview({
        preview,
        roots,
        onPick: pickSample,
        nativeRuntimeAvailable,
    });
    const fileCountIndex = buildFileCountIndex(activeRootId ? state.folderTrees[activeRootId] : undefined);
    const folderAvailable = canConnectFolder();

    return (
        <Stack className="h-full">
            {roots.length > 0 ? (
                <LibraryBrowserToolbar
                    title={<LibraryCrumbTitle activeRoot={activeRoot} currentFolder={currentFolder} />}
                    folderAvailable={folderAvailable}
                    showMap={showMap}
                    favoritesOnly={favoritesOnly}
                    onConnectFolder={() => {
                        void connectFolder();
                    }}
                    onToggleMap={() => setShowMap(!showMap)}
                    onToggleFavorites={() => setFavoritesOnly(!favoritesOnly)}
                />
            ) : null}
            {scanning ? <LibraryScanProgress scanProgress={scanProgress} /> : null}
            {roots.length === 0 ? (
                <EmptyLibrary
                    folderAvailable={folderAvailable}
                    onConnectFolder={() => {
                        void connectFolder();
                    }}
                />
            ) : null}
            {roots.length > 0 && activeRoot === undefined ? (
                <div className="min-h-0 flex-1 overflow-y-auto">
                    <LibraryRootsSection roots={roots} activeRootId={activeRootId} />
                </div>
            ) : null}
            {activeRoot ? (
                <ActiveLibraryPanel
                    rootSamples={rootSamples}
                    visible={visible}
                    shownFiles={shownFiles}
                    fileCountIndex={fileCountIndex}
                    listCursor={listCursor}
                    playerSample={playerSample}
                    searchQuery={searchQuery}
                    folderView={!searchQuery.trim()}
                    showMap={showMap}
                    showBrowserDecodeWarnings={!nativeRuntimeAvailable}
                    preview={preview}
                    previewController={previewController}
                    listRef={listRef}
                    setActiveIndex={moveCursor}
                    onPickSample={pickSample}
                    onAddSample={onAddSample}
                />
            ) : null}
        </Stack>
    );
}
