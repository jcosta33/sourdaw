import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight, Folder, FolderPlus, Search, X } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { basename_from_path } from '#/utils/path-basename';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type LibraryRoot, type SampleRecord } from '../../../models/LibraryTypes';
import { setActiveRoot, setCurrentFolder, setSearchQuery } from '../../../stores/libraryStore';
import { disconnectLibraryRoot } from '../../../useCases/connectFolder/disconnectLibraryRoot';
import { rescanRoot } from '../../../useCases/connectFolder/rescanRoot';
import { requestPermission } from '../../../useCases/requestPermission';
import { LibraryRootCard } from '../../components/LibraryRootCard';
import { SpatialMapRenderer } from '../SpatialMapRenderer';

import { formatLibraryStatus, resultCountLabel, UMAP_UNAVAILABLE_LABEL } from './catalog';

function rootPermissionHandler(root: LibraryRoot): (() => void) | undefined {
    if (root.status === 'permission_required') {
        return () => {
            void requestPermission(root.id);
        };
    }
    return undefined;
}

export function LibrarySearchBar({ searchQuery }: { searchQuery: string }): ReactElement {
    return (
        <Row gap={1} shrink={false} className="h-7 px-2 pb-1">
            <Search className="size-3 text-muted-foreground/40 shrink-0" />
            <Input
                type="text"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Search samples..."
                variant="inline"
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
    );
}

export function LibraryScanProgress({ scanProgress }: { scanProgress: number }): ReactElement {
    return (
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
    );
}

export function LibraryRootsSection({
    roots,
    activeRootId,
}: {
    roots: LibraryRoot[];
    activeRootId: string | null;
}): ReactElement {
    return (
        <Stack gap={0.5} shrink={false} className="px-1 pb-1">
            {roots.map((root) => (
                <LibraryRootCard
                    key={root.id}
                    root={root}
                    isActive={activeRootId === root.id}
                    onSelect={() => setActiveRoot(activeRootId === root.id ? null : root.id)}
                    onRescan={() => {
                        void rescanRoot(root.id);
                    }}
                    onRemove={() => {
                        void disconnectLibraryRoot(root.id);
                    }}
                    onRequestPermission={rootPermissionHandler(root)}
                />
            ))}
        </Stack>
    );
}

type EmptyLibraryProps = {
    folderAvailable: boolean;
    onConnectFolder: () => void;
};

export function EmptyLibrary({ folderAvailable, onConnectFolder }: EmptyLibraryProps): ReactElement {
    return (
        <DawBlockedState
            eyebrow="Sample Library"
            icon={<FolderPlus className="size-8" />}
            title="No folders connected"
            description={
                folderAvailable
                    ? 'Connect a folder from your computer to browse and search your samples.'
                    : 'Open the desktop app to connect a sample folder.'
            }
            summary="Your samples stay on this computer. Nothing is uploaded."
            action={
                folderAvailable ? (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="rounded-md bg-white/[0.08] px-3 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-white/[0.12]"
                        onClick={onConnectFolder}
                    >
                        Connect Sample Folder
                    </Button>
                ) : null
            }
        />
    );
}

export function SpatialMapSection({
    rootSamples,
    onPlaySample,
}: {
    rootSamples: SampleRecord[];
    onPlaySample: (sample: SampleRecord) => void;
}): ReactElement {
    return (
        <div className="p-2 shrink-0 border-b border-border/10">
            <Row justify="between" className="mb-1">
                <span className="text-[9px] font-medium text-muted-foreground">Timbral Proximity Map</span>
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
                    const sample = rootSamples.find((candidate) => candidate.id === id);
                    if (sample) {
                        onPlaySample(sample);
                    }
                }}
            />
        </div>
    );
}

export function LibraryBreadcrumb({
    rootName,
    currentFolder,
}: {
    rootName: string;
    currentFolder: string;
}): ReactElement {
    return (
        <Row gap={1} shrink={false} className="min-w-0 flex-1 overflow-x-auto text-[11px]">
            <Button
                variant="bare"
                size="bare"
                type="button"
                className="text-[9px] text-muted-foreground/50 hover:text-foreground transition-colors"
                onClick={() => setCurrentFolder(null)}
            >
                {rootName}
            </Button>
            {currentFolder.split('/').map((part, index, parts) => {
                const partPath = parts.slice(0, index + 1).join('/');
                return (
                    <Row as="span" gap={1} key={partPath}>
                        <span className="text-[9px] text-muted-foreground/30">/</span>
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            className={`text-[9px] transition-colors ${
                                index === parts.length - 1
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
    );
}

/**
 * The crumb row's title: "Folders" at the top, a back control to it inside a connected folder, and the
 * path (root, then each folder) inside a folder. Every level stays one click away.
 */
export function LibraryCrumbTitle({
    activeRoot,
    currentFolder,
}: {
    activeRoot: LibraryRoot | undefined;
    currentFolder: string | null;
}): ReactElement {
    if (!activeRoot) {
        return <span className="truncate text-[12px] text-foreground">Folders</span>;
    }
    if (currentFolder) {
        return <LibraryBreadcrumb rootName={activeRoot.name} currentFolder={currentFolder} />;
    }
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            aria-label="Back to Folders"
            className="flex min-w-0 items-center gap-1 text-[12px] text-muted-foreground/60 hover:text-foreground transition-colors"
            onClick={() => setActiveRoot(null)}
        >
            <ChevronLeft className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">Folders</span>
        </Button>
    );
}

export function LibraryStatusLine({
    searchQuery,
    fileCount,
    subfolderCount,
}: {
    searchQuery: string;
    fileCount: number;
    subfolderCount: number;
}): ReactElement {
    return (
        <div className="px-2 py-0.5 shrink-0">
            <span className="text-[8px] text-muted-foreground/40">
                {formatLibraryStatus({ searchQuery, fileCount, subfolderCount })}
            </span>
        </div>
    );
}

export function LibraryFoldersList({
    subfolders,
    fileCountIndex,
}: {
    subfolders: string[];
    fileCountIndex: Map<string, number>;
}): ReactElement {
    return (
        <>
            {subfolders.map((subPath) => {
                const name = basename_from_path(subPath);
                const count = fileCountIndex.get(subPath) ?? 0;
                return (
                    <Button
                        variant="bare"
                        size="bare"
                        key={subPath}
                        type="button"
                        aria-label={`Open folder ${name}, ${resultCountLabel(count, 'file')}`}
                        className={`w-full flex items-start gap-2 px-2 py-1.5 rounded hover:bg-white/[0.04] text-left group ${FORCED_EDGE_CLASS_NAME}`}
                        onClick={() => setCurrentFolder(subPath)}
                    >
                        <Folder className="mt-0.5 size-3.5 shrink-0 text-amber-500/60" aria-hidden="true" />
                        <span className="grid flex-1 min-w-0 gap-px">
                            <span className="truncate text-xs text-foreground">{name}</span>
                            <span className="truncate text-[11px] text-muted-foreground/60">
                                {resultCountLabel(count, 'file')}
                            </span>
                        </span>
                        <ChevronRight className="mt-1 size-3 shrink-0 text-muted-foreground/20 group-hover:text-muted-foreground/60 transition-colors" />
                    </Button>
                );
            })}
        </>
    );
}
