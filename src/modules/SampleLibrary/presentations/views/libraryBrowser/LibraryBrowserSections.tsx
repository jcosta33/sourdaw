import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight, Folder } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { basename_from_path } from '#/utils/path-basename';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type LibraryRoot, type SampleRecord } from '../../../models/LibraryTypes';
import { setActiveRoot, setCurrentFolder } from '../../../stores/libraryStore';
import { disconnectLibraryRoot } from '../../../useCases/connectFolder/disconnectLibraryRoot';
import { rescanRoot } from '../../../useCases/connectFolder/rescanRoot';
import { requestPermission } from '../../../useCases/requestPermission';
import { LIBRARY_FOLDER_ICON_CLASS, LibraryRootCard } from '../../components/LibraryRootCard';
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
        <Stack gap={0.5} shrink={false} className="pb-1">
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
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-2 text-center">
            <p className="text-sm text-foreground">No folders connected</p>
            <p className="text-[11px] text-muted-foreground">
                Your samples stay on this computer. Nothing is uploaded.
            </p>
            {folderAvailable ? (
                <LatchButton size="md" className="px-3.5 text-[11px]" onClick={onConnectFolder}>
                    Connect Sample Folder
                </LatchButton>
            ) : (
                <p className="text-[11px] text-muted-foreground">Open the desktop app to connect a sample folder.</p>
            )}
        </div>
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

/** The folder one level up, or null for the root's top level. */
function parentFolderPath(folderPath: string): string | null {
    const separatorIndex = folderPath.lastIndexOf('/');
    return separatorIndex === -1 ? null : folderPath.slice(0, separatorIndex);
}

function LibraryBackControl({
    label,
    ariaLabel,
    title,
    onClick,
}: {
    label: string;
    ariaLabel: string;
    title: string;
    onClick: () => void;
}): ReactElement {
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            aria-label={ariaLabel}
            title={title}
            className="flex min-w-0 max-w-full items-center gap-1 text-[12px] text-foreground transition-colors"
            onClick={onClick}
        >
            <ChevronLeft className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{label}</span>
        </Button>
    );
}

/**
 * The crumb row's title. At the top it reads "Folders". Inside a root it is one back control naming the
 * current level ("‹ Loops", or the root's name at its top level); back goes one level up, and from the
 * root's top level back to the folder list. The full path is kept in the title.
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
    if (!currentFolder) {
        return (
            <LibraryBackControl
                label={activeRoot.name}
                ariaLabel={`Back to Folders from ${activeRoot.name}`}
                title={activeRoot.name}
                onClick={() => setActiveRoot(null)}
            />
        );
    }
    const parentPath = parentFolderPath(currentFolder);
    const parentName = parentPath === null ? activeRoot.name : basename_from_path(parentPath);
    const currentName = basename_from_path(currentFolder);
    return (
        <LibraryBackControl
            label={currentName}
            ariaLabel={`Back to ${parentName} from ${currentName}`}
            title={`${activeRoot.name}/${currentFolder}`}
            onClick={() => setCurrentFolder(parentPath)}
        />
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

export function LibrarySamplesHeader({ fileCount }: { fileCount: number }): ReactElement {
    return (
        <Row justify="between" className="px-1 pt-1.5 pb-0.5">
            <span className="text-[11px] text-muted-foreground">Samples</span>
            <span className="font-sans tabular-nums text-[11px] text-text-tertiary">{fileCount}</span>
        </Row>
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
                        className={`w-full flex items-center gap-2 px-1 h-7 rounded hover:bg-white/[0.04] text-left group ${FORCED_EDGE_CLASS_NAME}`}
                        onClick={() => setCurrentFolder(subPath)}
                    >
                        <Folder className={`size-3.5 shrink-0 ${LIBRARY_FOLDER_ICON_CLASS}`} aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate text-xs text-foreground">{name}</span>
                        <span className="shrink-0 font-sans tabular-nums text-[11px] text-text-tertiary">{count}</span>
                        <ChevronRight className="size-3 shrink-0 text-text-tertiary group-hover:text-foreground transition-colors" />
                    </Button>
                );
            })}
        </>
    );
}
