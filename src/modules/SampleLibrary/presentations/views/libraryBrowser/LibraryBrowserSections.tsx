import { type ReactElement } from 'react';

import { ChevronRight, Folder, FolderPlus, Search, X } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { basename_from_path } from '#/utils/path-basename';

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
        <Row gap={1} shrink={false} className="px-2 pb-1">
            <Search className="size-3 text-muted-foreground/40 shrink-0" />
            <DawCompactInput
                type="text"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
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
            summary="Local folders only. No upload, no account, and your files stay on your machine."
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
        <Row wrap gap={1} shrink={false} className="px-2 py-1 border-b border-border/10">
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
                                    ? `rounded-sm ${PICK_ONE_ROW_CLASS_NAMES.selected}`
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
        </>
    );
}
