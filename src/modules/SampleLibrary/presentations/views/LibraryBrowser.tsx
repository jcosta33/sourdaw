/**
 * LibraryBrowser — main sample library view for the sidebar.
 *
 * Features:
 * - Connect folder button (plug and play, no account)
 * - Connected roots with status indicators
 * - File-explorer view: folders and audio files in a unified navigatable list
 * - Searchable across entire root
 * - Sample preview, favorites, drag-to-timeline
 */
import { type ReactElement, useState, useRef, useEffect, useId } from 'react';

import { Folder, FolderPlus, ChevronRight, Search, Star, X } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { getCachedAudioBuffer, type playAudioBufferPreview } from '#/modules/AudioEngine/useCases';
import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';
import { SAMPLE_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { basename_from_path } from '#/utils/path-basename';

import { type FolderNode, type SampleRecord, isBrowserDecodeRisky, toBpm } from '../../models/LibraryTypes';
import {
    defaultLibraryState,
    libraryStore,
    setActiveRoot,
    setCurrentFolder,
    setSearchQuery,
    setFavoritesOnly,
} from '../../stores/libraryStore';
import { connectFolder } from '../../useCases/connectFolder/connectFolder';
import { disconnectLibraryRoot } from '../../useCases/connectFolder/disconnectLibraryRoot';
import { rescanRoot } from '../../useCases/connectFolder/rescanRoot';
import { ensureFactorySampleBuffer } from '../../useCases/ensureFactorySampleBuffer';
import { findSimilarSamples } from '../../useCases/findSimilarSamples';
import { isNativeSampleLibraryRuntimeAvailable } from '../../useCases/isNativeSampleLibraryRuntimeAvailable';
import { readNativeLibrarySampleFile } from '../../useCases/readNativeLibrarySampleFile';
import { requestPermission } from '../../useCases/requestPermission';
import { toggleFavorite } from '../../useCases/toggleFavorite';
import { LibraryRootCard } from '../components/LibraryRootCard';
import { SampleRow } from '../components/SampleRow';

import { SpatialMapRenderer } from './SpatialMapRenderer';

type PreviewSchedule = NonNullable<Parameters<typeof playAudioBufferPreview>[0]['schedule']>;

type LibraryPreview = {
    playingId: string | null;
    prepareSync: (sourceBpm: number) => PreviewSchedule | null;
    play: (id: string, buffer: AudioBuffer, schedule?: PreviewSchedule) => void;
    playFile: (id: string, file: File, schedule?: PreviewSchedule) => Promise<void>;
    stop: () => void;
};

type LibraryBrowserProps = {
    preview: LibraryPreview;
    /**
     * Places a sample on the timeline. The embedding surface owns placement
     * (target track, position), so rows show their add control only when given.
     */
    onAddSample?: (sample: { id: string; name: string; path: string; libraryRootId: string }) => void;
};

// Numeric-aware collator so file lists order "Kick 1, Kick 2, … Kick 10" rather
// than the lexicographic "Kick 1, Kick 10, Kick 2". Created once at module scope.
const fileNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// The embedding pipeline that feeds this projection is not wired in this build
// (no producer writes sample embeddings via setEmbedding), so re-projection is
// inert. Surface the control as unavailable instead of a button that no-ops.
const UMAP_UNAVAILABLE_LABEL = 'Timbral proximity re-projection is not available in this build';

/** Recursive file count for every folder path in a tree, rolled up once. */
function buildFileCountIndex(tree: FolderNode | undefined): Map<string, number> {
    const index = new Map<string, number>();
    if (!tree) {
        return index;
    }
    // buildFolderTree records each node's immediate file count; sum the subtree
    // bottom-up so a subfolder label lookup is O(1) instead of rescanning every
    // sample (the previous countFilesIn was O(samples) per visible subfolder).
    const rollup = (node: FolderNode): number => {
        let total = node.fileCount;
        for (const child of node.children) {
            total += rollup(child);
        }
        index.set(node.path, total);
        return total;
    };
    rollup(tree);
    return index;
}

export const LibraryBrowser = ({ preview, onAddSample }: LibraryBrowserProps): ReactElement => {
    const state = useStore(libraryStore, defaultLibraryState);

    const addToTrackHandler = (sample: SampleRecord): (() => void) | undefined => {
        if (!onAddSample) {
            return undefined;
        }
        return () =>
            onAddSample({
                id: sample.id,
                name: sample.displayName,
                path: sample.relativePath,
                libraryRootId: sample.libraryRootId,
            });
    };

    const [showSearch, setShowSearch] = useState(false);
    const [showMap, setShowMap] = useState(false);
    const [syncToProjectTempo, setSyncToProjectTempo] = useState(false);
    const [sourceBpmDrafts, setSourceBpmDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
    const [loadingSyncId, setLoadingSyncId] = useState<string | null>(null);
    const sourceBpmId = useId();
    const sourceBpmHelpId = useId();
    // Roving-tabindex cursor for the sample listbox.
    const [activeIndex, setActiveIndex] = useState(0);
    const listRef = useRef<HTMLDivElement>(null);

    const previewRef = useRef(preview);
    previewRef.current = preview;

    // Cache resolved directory sub-handles per root+folder so repeated previews
    // of clips in the same folder do not re-walk the handle chain (one IPC trip
    // per path segment) on every click.
    const dirHandleCacheRef = useRef<Map<string, FileSystemDirectoryHandle>>(new Map());
    const previewRequestIdRef = useRef<number>(0);

    const handleStopPreview = (): void => {
        previewRequestIdRef.current++;
        setLoadingSyncId(null);
        previewRef.current.stop();
    };

    useEffect(() => {
        return () => {
            previewRequestIdRef.current++;
            previewRef.current.stop();
        };
    }, []);

    if (!state) {
        return <div />;
    }

    const activeRootId = state.activeRootId;
    // Roll the tree's per-folder counts into recursive totals once per render;
    // React Compiler memoizes this, so countFilesIn is an O(1) Map lookup.
    const fileCountIndex = buildFileCountIndex(activeRootId ? state.folderTrees[activeRootId] : undefined);

    const { roots, samples, currentFolder, searchQuery, favoritesOnly, scanning, scanProgress } = state;

    const activeRoot = roots.find((r) => r.id === activeRootId);
    const nativeRuntimeAvailable = isNativeSampleLibraryRuntimeAvailable();
    const showBrowserDecodeWarnings = !nativeRuntimeAvailable;

    // All samples for the active root
    const rootSamples = activeRootId ? samples.filter((s) => s.libraryRootId === activeRootId) : [];

    // Current folder path — empty string means root level
    const folderPrefix = currentFolder ?? '';

    // When searching: flat list of all matching files across entire root
    // When browsing: immediate subfolders + direct files at current level
    let visibleFiles = rootSamples.filter((s) => s.folder === folderPrefix);
    let visibleSubfolders: string[] = [];

    if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        if (q.startsWith('similar:')) {
            const sampleId = searchQuery.split(':')[1];
            const similar = sampleId ? findSimilarSamples(sampleId) : undefined;
            const similarIds = similar?.status === 'matches' ? similar.sampleIds : [];
            visibleFiles = rootSamples.filter((s) => similarIds.includes(s.id));
        } else {
            visibleFiles = rootSamples.filter(
                (s) =>
                    s.displayName.toLowerCase().includes(q) ||
                    s.relativePath.toLowerCase().includes(q) ||
                    s.tags.some((t) => t.toLowerCase().includes(q))
            );
        }
    } else {
        // Collect unique immediate subfolders at the current level
        const subfolderSet = new Set<string>();
        for (const sample of rootSamples) {
            if (folderPrefix === '') {
                // At root: first path segment of any non-root folder
                if (sample.folder !== '') {
                    const topSegment = sample.folder.split('/')[0];
                    if (topSegment) {
                        subfolderSet.add(topSegment);
                    }
                }
            } else if (sample.folder.startsWith(`${folderPrefix}/`)) {
                // Inside a subfolder: next segment after the current prefix
                const rest = sample.folder.slice(folderPrefix.length + 1);
                const nextSegment = rest.split('/')[0];
                if (nextSegment) {
                    subfolderSet.add(`${folderPrefix}/${nextSegment}`);
                }
            }
        }
        visibleSubfolders = [...subfolderSet].sort((a, b) => {
            const aName = basename_from_path(a);
            const bName = basename_from_path(b);
            return fileNameCollator.compare(aName, bName);
        });
    }

    if (favoritesOnly) {
        visibleFiles = visibleFiles.filter((s) => s.favorite);
    }
    visibleFiles = [...visibleFiles].sort((a, b) => fileNameCollator.compare(a.displayName, b.displayName));

    // ── Sample listbox: roving tabindex + arrow-key navigation ──
    const shownFiles = visibleFiles.slice(0, 500);
    const listCursor = Math.min(activeIndex, Math.max(0, shownFiles.length - 1));
    const auditionCandidate = shownFiles[listCursor];
    const auditioningId = loadingSyncId ?? preview.playingId;

    const sourceBpmDraft = (sample: SampleRecord): string => {
        const draft = sourceBpmDrafts.get(sample.id);
        if (draft !== undefined) {
            return draft;
        }
        const bpm = sample.analysis?.bpm;
        return bpm !== undefined && Number.isFinite(bpm) && bpm > 0 ? String(bpm) : '';
    };
    const moveListFocus = (next: number): void => {
        const clamped = Math.max(0, Math.min(shownFiles.length - 1, next));
        setActiveIndex(clamped);
        const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
        options?.[clamped]?.focus();
    };
    const onOptionKeyDown =
        (index: number) =>
        (e: React.KeyboardEvent): void => {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                moveListFocus(index + 1);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                moveListFocus(index - 1);
            } else if (e.key === 'Home') {
                e.preventDefault();
                moveListFocus(0);
            } else if (e.key === 'End') {
                e.preventDefault();
                moveListFocus(shownFiles.length - 1);
            }
        };

    // Recursive file count under a folder path — used for subfolder labels.
    // O(1) lookup against the precomputed rollup; falls back to 0 for a path the
    // tree hasn't indexed yet (e.g. mid-scan before the tree is rebuilt).
    const countFilesIn = (path: string): number => fileCountIndex.get(path) ?? 0;

    const handleConnectFolder = (): void => {
        void connectFolder();
    };

    const playSample = async (sample: SampleRecord): Promise<void> => {
        handleStopPreview();
        const requestId = previewRequestIdRef.current;
        if (!syncToProjectTempo) {
            await openSamplePreview(sample, requestId);
            return;
        }

        const sampleIndex = shownFiles.findIndex(({ id }) => id === sample.id);
        if (sampleIndex !== -1) {
            setActiveIndex(sampleIndex);
        }
        const sourceBpm = toBpm(Number(sourceBpmDraft(sample)));
        if (sourceBpm === undefined) {
            notifyUser('Enter a source BPM from 20 to 400, or turn off Sync to audition in Raw mode.', 'warning');
            return;
        }
        const schedule = previewRef.current.prepareSync(sourceBpm);
        if (schedule === null) {
            return;
        }
        setLoadingSyncId(sample.id);
        try {
            await openSamplePreview(sample, requestId, schedule);
        } finally {
            if (previewRequestIdRef.current === requestId) {
                setLoadingSyncId(null);
            }
        }
    };

    const openSamplePreview = async (
        sample: SampleRecord,
        requestId: number,
        schedule?: PreviewSchedule
    ): Promise<void> => {
        const playBuffer = (buffer: AudioBuffer): void => {
            if (schedule) {
                previewRef.current.play(sample.id, buffer, schedule);
            } else {
                previewRef.current.play(sample.id, buffer);
            }
        };
        const root = roots.find((r) => r.id === sample.libraryRootId);
        if (!root) {
            return;
        }

        const cachedBuffer = getCachedAudioBuffer({ bufferId: sample.id });
        if (cachedBuffer) {
            if (previewRequestIdRef.current !== requestId) {
                return;
            }
            playBuffer(cachedBuffer);
            return;
        }

        if (root.id === FACTORY_LIBRARY_ROOT_ID) {
            const factoryBuffer = await ensureFactorySampleBuffer({ sampleId: sample.id });
            if (previewRequestIdRef.current !== requestId) {
                return;
            }
            if (factoryBuffer.status !== 'resolved') {
                notifyUser(`"${sample.displayName}" can't be previewed — audio buffer is not available.`, 'warning');
                return;
            }
            playBuffer(factoryBuffer.buffer);
            return;
        }

        // Warn before attempting formats the browser commonly cannot decode, so a
        // failed preview is explained rather than appearing to do nothing. The
        // desktop build decodes these natively, so the warning is browser-only.
        if (showBrowserDecodeWarnings && isBrowserDecodeRisky(sample.ext)) {
            notifyUser(
                `"${sample.displayName}" is a .${sample.ext} file — your browser may not be able to preview it.`,
                'warning'
            );
        }

        if (previewRequestIdRef.current !== requestId) {
            return;
        }

        try {
            let file: File;
            if (nativeRuntimeAvailable && root.provider === 'desktop' && root.rootRef) {
                file = await readNativeLibrarySampleFile({
                    rootPath: root.rootRef,
                    relativePath: sample.relativePath,
                    fallbackName: sample.displayName,
                });
            } else if (root.handle) {
                // Browser FileSystem Access API: walk the directory handle, but
                // memoize each resolved sub-handle so previewing several clips in
                // the same folder doesn't re-walk (and re-IPC) the whole chain.
                const pathParts = sample.relativePath.split('/');
                const fileName = pathParts.pop()!;
                const cache = dirHandleCacheRef.current;
                let dirHandle: FileSystemDirectoryHandle = root.handle;
                let resolvedPath = '';
                for (const part of pathParts) {
                    if (previewRequestIdRef.current !== requestId) {
                        return;
                    }
                    resolvedPath = resolvedPath ? `${resolvedPath}/${part}` : part;
                    const cacheKey = `${root.id} ${resolvedPath}`;
                    const cached = cache.get(cacheKey);
                    if (cached) {
                        dirHandle = cached;
                    } else {
                        dirHandle = await dirHandle.getDirectoryHandle(part);
                        cache.set(cacheKey, dirHandle);
                    }
                }
                if (previewRequestIdRef.current !== requestId) {
                    return;
                }
                const fileHandle = await dirHandle.getFileHandle(fileName);
                if (previewRequestIdRef.current !== requestId) {
                    return;
                }
                file = await fileHandle.getFile();
            } else {
                // No usable access path (e.g. an offline/path_missing root).
                notifyUser(`"${sample.displayName}" can't be previewed — its folder is not accessible.`, 'warning');
                return;
            }

            if (previewRequestIdRef.current !== requestId) {
                return;
            }
            if (schedule) {
                await previewRef.current.playFile(sample.id, file, schedule);
            } else {
                await previewRef.current.playFile(sample.id, file);
            }
        } catch {
            if (previewRequestIdRef.current !== requestId) {
                return;
            }
            // File access failed (moved, permissions revoked, native read error).
            notifyUser(`Could not open "${sample.displayName}" for preview.`, 'warning');
        }
    };

    // "Find similar" must be observable in every state: no embedding producer
    // runs in this build, so unavailable analysis and empty results each tell
    // the user what happened instead of silently doing nothing.
    const handleFindSimilar = (sample: (typeof rootSamples)[number]): void => {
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
    };

    return (
        <Stack className="h-full">
            {/* ── Header ── */}
            <Row gap={1} shrink={false} className="px-2 pb-1">
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium text-foreground/70 hover:text-foreground hover:bg-white/[0.06] transition-colors"
                    onClick={handleConnectFolder}
                >
                    <FolderPlus className="size-3" />
                    Connect Folder
                </Button>
                <div className="flex-1" />
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label="Search library"
                    aria-pressed={showSearch}
                    className={`size-5 rounded flex items-center justify-center transition-colors ${
                        showSearch ? 'bg-white/10 text-foreground' : 'text-muted-foreground/50 hover:text-foreground'
                    }`}
                    onClick={() => setShowSearch(!showSearch)}
                    title="Search library"
                >
                    <Search className="size-3" />
                </Button>

                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label="Timbral spatial map"
                    aria-pressed={showMap}
                    className={`size-5 rounded flex items-center justify-center transition-colors ${
                        showMap
                            ? 'bg-accent-cyan/20 text-accent-cyan'
                            : 'text-muted-foreground/50 hover:text-foreground'
                    }`}
                    onClick={() => setShowMap(!showMap)}
                    title="Timbral Spatial Map (G3)"
                >
                    <span className="text-[8px] font-bold">MAP</span>
                </Button>

                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label="Show favorites only"
                    aria-pressed={favoritesOnly}
                    className={`size-5 rounded flex items-center justify-center transition-colors ${
                        favoritesOnly
                            ? 'bg-amber-500/20 text-amber-400'
                            : 'text-muted-foreground/50 hover:text-foreground'
                    }`}
                    onClick={() => setFavoritesOnly(!favoritesOnly)}
                    title="Show favorites only"
                >
                    <Star className="size-3" />
                </Button>
            </Row>

            {/* ── Search bar ── */}
            {showSearch ? (
                <Row gap={1} shrink={false} className="px-2 pb-1">
                    <Search className="size-3 text-muted-foreground/40 shrink-0" />
                    <DawCompactInput
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search samples..."
                        size="micro"
                        className="flex-1 border-0 bg-transparent px-0 text-[10px] text-foreground shadow-none placeholder:text-muted-foreground/30 focus-visible:ring-0"
                        autoFocus
                    />
                    {searchQuery ? (
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            className="size-3 text-muted-foreground/40 hover:text-foreground"
                            onClick={() => setSearchQuery('')}
                        >
                            <X className="size-3" />
                        </Button>
                    ) : null}
                </Row>
            ) : null}

            {/* ── Scan progress ── */}
            {scanning ? (
                <div className="px-2 pb-1 shrink-0">
                    <div
                        role="progressbar"
                        aria-label="Scanning library folder"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(scanProgress * 100)}
                        className="h-1 bg-surface-inset rounded-full overflow-hidden"
                    >
                        <div
                            className="h-full bg-amber-500 transition-all duration-300"
                            style={{ width: `${scanProgress * 100}%` }}
                        />
                    </div>
                    <span className="text-[8px] text-muted-foreground/40" aria-live="polite">
                        Scanning...
                    </span>
                </div>
            ) : null}

            {/* ── Empty state ── */}
            {roots.length === 0 ? (
                <DawBlockedState
                    eyebrow="Sample Library"
                    icon={<FolderPlus className="size-8" />}
                    title="No folders connected"
                    description="Connect a folder from your computer to browse and search your samples."
                    summary="Local folders only. No upload, no account, and your files stay on your machine."
                    action={
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            className="rounded-md bg-white/[0.08] px-3 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-white/[0.12]"
                            onClick={handleConnectFolder}
                        >
                            Connect Sample Folder
                        </Button>
                    }
                />
            ) : null}

            {/* ── Connected roots ── */}
            {roots.length > 0 ? (
                <Stack gap={0.5} shrink={false} className="px-1 pb-1">
                    {roots.map((root) => (
                        <LibraryRootCard
                            key={root.id}
                            root={root}
                            isActive={activeRootId === root.id}
                            onSelect={() => setActiveRoot(activeRootId === root.id ? null : root.id)}
                            onRescan={() => void rescanRoot(root.id)}
                            onRemove={() => void disconnectLibraryRoot(root.id)}
                            onRequestPermission={
                                root.status === 'permission_required'
                                    ? () => void requestPermission(root.id)
                                    : undefined
                            }
                        />
                    ))}
                </Stack>
            ) : null}

            {/* ── File explorer ── */}
            {activeRoot ? (
                <Stack grow className="overflow-hidden">
                    {/* G3: Spatial Map View */}
                    {showMap ? (
                        <div className="p-2 shrink-0 border-b border-border/10">
                            <Row justify="between" className="mb-1">
                                <span className="text-[9px] font-medium text-muted-foreground">
                                    Timbral Proximity Map
                                </span>
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    disabled
                                    className="text-[8px] text-muted-foreground/40 cursor-not-allowed"
                                    title={UMAP_UNAVAILABLE_LABEL}
                                    aria-label={`Re-project UMAP unavailable: ${UMAP_UNAVAILABLE_LABEL}`}
                                >
                                    Re-project UMAP
                                </Button>
                            </Row>
                            <SpatialMapRenderer
                                width={240}
                                height={180}
                                onSampleClick={(id) => {
                                    const s = rootSamples.find((x) => x.id === id);
                                    if (s) {
                                        void playSample(s);
                                    }
                                }}
                            />
                        </div>
                    ) : null}

                    {/* Breadcrumb — shown when navigated into a subfolder */}
                    {currentFolder ? (
                        <Row wrap gap={1} shrink={false} className="px-2 py-1 border-b border-border/10">
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                className="text-[9px] text-muted-foreground/50 hover:text-foreground transition-colors"
                                onClick={() => setCurrentFolder(null)}
                            >
                                {activeRoot.name}
                            </Button>
                            {currentFolder.split('/').map((part, i, arr) => {
                                const partPath = arr.slice(0, i + 1).join('/');
                                return (
                                    <Row as="span" gap={1} key={partPath}>
                                        <span className="text-[9px] text-muted-foreground/30">/</span>
                                        <Button
                                            variant="bare"
                                            size="bare"
                                            type="button"
                                            className={`text-[9px] transition-colors ${
                                                i === arr.length - 1
                                                    ? 'text-foreground font-medium'
                                                    : 'text-muted-foreground/50 hover:text-foreground'
                                            }`}
                                            onClick={() => setCurrentFolder(partPath)}
                                        >
                                            {part}
                                        </Button>
                                    </Row>
                                );
                            })}
                        </Row>
                    ) : null}

                    {/* Status line */}
                    <div className="px-2 py-0.5 shrink-0">
                        <span className="text-[8px] text-muted-foreground/40">
                            {searchQuery.trim()
                                ? `${visibleFiles.length} result${visibleFiles.length !== 1 ? 's' : ''} for "${searchQuery}"`
                                : `${visibleSubfolders.length > 0 ? `${visibleSubfolders.length} folder${visibleSubfolders.length !== 1 ? 's' : ''} · ` : ''}${visibleFiles.length} file${visibleFiles.length !== 1 ? 's' : ''}`}
                        </span>
                    </div>

                    {auditionCandidate ? (
                        <Stack gap={0.5} shrink={false} className="px-2 pb-1 text-xs text-muted-foreground">
                            <label className="flex items-center gap-1.5">
                                <input
                                    type="checkbox"
                                    checked={syncToProjectTempo}
                                    className="accent-accent-cyan"
                                    onChange={(event) => {
                                        handleStopPreview();
                                        setSyncToProjectTempo(event.currentTarget.checked);
                                    }}
                                />
                                Sync to project tempo
                            </label>
                            {syncToProjectTempo ? (
                                <div>
                                    <Row gap={1} align="center">
                                        <label htmlFor={sourceBpmId}>Source BPM</label>
                                        <DawCompactInput
                                            key={auditionCandidate.id}
                                            id={sourceBpmId}
                                            type="number"
                                            step="any"
                                            inputMode="decimal"
                                            size="micro"
                                            className="w-20"
                                            aria-describedby={sourceBpmHelpId}
                                            value={sourceBpmDraft(auditionCandidate)}
                                            onChange={(event) => {
                                                const draft = event.currentTarget.value;
                                                setSourceBpmDrafts((drafts) =>
                                                    new Map(drafts).set(auditionCandidate.id, draft)
                                                );
                                            }}
                                        />
                                    </Row>
                                    <p id={sourceBpmHelpId}>
                                        {auditionCandidate.displayName}. Enter its known BPM (20–400). Sync plays one
                                        pass from the next available bar and changes pitch with tempo.
                                    </p>
                                </div>
                            ) : null}
                        </Stack>
                    ) : null}

                    {/* Unified list: subfolders then files */}
                    <div className="flex-1 overflow-y-auto px-1">
                        {visibleSubfolders.map((subPath) => {
                            const name = basename_from_path(subPath);
                            const count = countFilesIn(subPath);
                            return (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    key={subPath}
                                    type="button"
                                    aria-label={`Open folder ${name}, ${count} file${count !== 1 ? 's' : ''}`}
                                    className="w-full flex items-center gap-2 px-2 py-0.5 rounded hover:bg-white/[0.04] text-left group"
                                    onClick={() => setCurrentFolder(subPath)}
                                >
                                    <Folder className="size-3 shrink-0 text-amber-500/60" aria-hidden="true" />
                                    <span className="flex-1 min-w-0 text-[10px] text-foreground truncate">{name}</span>
                                    <span className="text-[8px] text-muted-foreground/40 tabular-nums">{count}</span>
                                    <ChevronRight className="size-3 shrink-0 text-muted-foreground/20 group-hover:text-muted-foreground/60 transition-colors" />
                                </Button>
                            );
                        })}

                        <div
                            ref={listRef}
                            role="listbox"
                            aria-label="Samples"
                            aria-orientation="vertical"
                            className="@container"
                        >
                            {shownFiles.map((sample, index) => (
                                <SampleRow
                                    key={sample.id}
                                    sample={sample}
                                    isPlaying={auditioningId === sample.id}
                                    showBrowserDecodeWarnings={showBrowserDecodeWarnings}
                                    tabIndex={index === listCursor ? 0 : -1}
                                    onKeyDown={onOptionKeyDown(index)}
                                    onPlay={() => {
                                        void playSample(sample);
                                    }}
                                    onStop={handleStopPreview}
                                    onToggleFavorite={() => void toggleFavorite(sample.id)}
                                    onFindSimilar={() => handleFindSimilar(sample)}
                                    onAddToTrack={addToTrackHandler(sample)}
                                    onDragStart={(e) => {
                                        e.dataTransfer.setData(
                                            SAMPLE_DRAG_MIME_TYPE,
                                            JSON.stringify({
                                                name: sample.displayName,
                                                id: sample.id,
                                                path: sample.relativePath,
                                                libraryRootId: sample.libraryRootId,
                                                bpm: sample.analysis?.bpm,
                                                key: sample.analysis?.key,
                                            })
                                        );
                                        e.dataTransfer.effectAllowed = 'copy';
                                    }}
                                    onClick={() => {
                                        setActiveIndex(index);
                                        if (auditioningId === sample.id) {
                                            handleStopPreview();
                                        } else {
                                            void playSample(sample);
                                        }
                                    }}
                                />
                            ))}
                        </div>

                        {visibleFiles.length > 500 ? (
                            <div className="text-center py-2 text-[9px] text-muted-foreground/40">
                                Showing first 500 of {visibleFiles.length} files
                            </div>
                        ) : null}
                    </div>
                </Stack>
            ) : null}
        </Stack>
    );
};
