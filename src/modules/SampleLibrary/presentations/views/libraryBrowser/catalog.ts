import { basename_from_path } from '#/utils/path-basename';

import { type Bpm, type FolderNode, type SampleRecord, toBpm } from '../../../models/LibraryTypes';
import { findSimilarSamples } from '../../../useCases/findSimilarSamples';

// Numeric-aware collator so file lists order "Kick 1, Kick 2, … Kick 10" rather
// than the lexicographic "Kick 1, Kick 10, Kick 2". Created once at module scope.
export const fileNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// The embedding pipeline that feeds this projection is not wired in this build
// (no producer writes sample embeddings via setEmbedding), so re-projection is
// inert. Surface the control as unavailable instead of a button that no-ops.
export const UMAP_UNAVAILABLE_LABEL = 'Timbral proximity re-projection is not available in this build';

/** Recursive file count for every folder path in a tree, rolled up once. */
export function buildFileCountIndex(tree: FolderNode | undefined): Map<string, number> {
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

export type VisibleLibraryEntries = {
    files: SampleRecord[];
    subfolders: string[];
    /** The folder has subfolders and no samples of its own, whatever a filter hides. An empty folder is not one. */
    holdsFoldersOnly: boolean;
};

export type VisibleLibraryEntriesInput = {
    rootSamples: readonly SampleRecord[];
    currentFolder: string | null;
    searchQuery: string;
    favoritesOnly: boolean;
};

function compareSamplesByName(left: SampleRecord, right: SampleRecord): number {
    return fileNameCollator.compare(left.displayName, right.displayName);
}

function compareSubfolders(left: string, right: string): number {
    return fileNameCollator.compare(basename_from_path(left), basename_from_path(right));
}

function getImmediateSubfolder(folder: string, folderPrefix: string): string | null {
    if (folderPrefix === '') {
        if (folder === '') {
            return null;
        }
        const topSegment = folder.split('/')[0];
        return topSegment ? topSegment : null;
    }
    if (!folder.startsWith(`${folderPrefix}/`)) {
        return null;
    }
    const rest = folder.slice(folderPrefix.length + 1);
    const nextSegment = rest.split('/')[0];
    return nextSegment ? `${folderPrefix}/${nextSegment}` : null;
}

function collectSubfolders(rootSamples: readonly SampleRecord[], folderPrefix: string): string[] {
    const subfolderSet = new Set<string>();
    for (const sample of rootSamples) {
        const subfolder = getImmediateSubfolder(sample.folder, folderPrefix);
        if (subfolder !== null) {
            subfolderSet.add(subfolder);
        }
    }
    return [...subfolderSet].sort(compareSubfolders);
}

function matchesLibrarySearch(sample: SampleRecord, query: string): boolean {
    return (
        sample.displayName.toLowerCase().includes(query) ||
        sample.relativePath.toLowerCase().includes(query) ||
        sample.tags.some((tag) => tag.toLowerCase().includes(query))
    );
}

function getSimilarSearchIds(searchQuery: string): readonly string[] {
    const sampleId = searchQuery.split(':')[1];
    if (!sampleId) {
        return [];
    }
    const similar = findSimilarSamples(sampleId);
    if (similar.status === 'matches') {
        return similar.sampleIds;
    }
    return [];
}

function filterSearchedSamples(rootSamples: readonly SampleRecord[], searchQuery: string): SampleRecord[] {
    const query = searchQuery.toLowerCase();
    if (query.startsWith('similar:')) {
        const similarIds = getSimilarSearchIds(searchQuery);
        return rootSamples.filter((sample) => similarIds.includes(sample.id));
    }
    return rootSamples.filter((sample) => matchesLibrarySearch(sample, query));
}

export function deriveVisibleLibraryEntries({
    rootSamples,
    currentFolder,
    searchQuery,
    favoritesOnly,
}: VisibleLibraryEntriesInput): VisibleLibraryEntries {
    let visibleFiles: SampleRecord[];
    let visibleSubfolders: string[] = [];
    if (searchQuery.trim()) {
        visibleFiles = filterSearchedSamples(rootSamples, searchQuery);
    } else {
        const folderPrefix = currentFolder ?? '';
        visibleFiles = rootSamples.filter((sample) => sample.folder === folderPrefix);
        visibleSubfolders = collectSubfolders(rootSamples, folderPrefix);
    }
    const holdsFoldersOnly = visibleFiles.length === 0 && visibleSubfolders.length > 0;
    if (favoritesOnly) {
        visibleFiles = visibleFiles.filter((sample) => sample.favorite);
    }
    visibleFiles.sort(compareSamplesByName);
    return { files: visibleFiles, subfolders: visibleSubfolders, holdsFoldersOnly };
}

export type SourceBpmDraftReader = {
    read: (sample: SampleRecord) => string | undefined;
};

export function resolveSourceBpmDraft(sourceBpmDrafts: SourceBpmDraftReader, sample: SampleRecord | undefined): string {
    if (!sample) {
        return '';
    }
    const draft = sourceBpmDrafts.read(sample);
    if (draft !== undefined) {
        return draft;
    }
    const bpm = sample.analysis?.bpm;
    if (bpm !== undefined && Number.isFinite(bpm) && bpm > 0) {
        return String(bpm);
    }
    return '';
}

export function readSourceBpmFromDraft(draft: string): Bpm | undefined {
    return toBpm(Number(draft));
}

export function resultCountLabel(count: number, noun: string): string {
    if (count === 1) {
        return `${count} ${noun}`;
    }
    return `${count} ${noun}s`;
}

export function formatLibraryStatus({
    searchQuery,
    fileCount,
    subfolderCount,
}: {
    searchQuery: string;
    fileCount: number;
    subfolderCount: number;
}): string {
    if (searchQuery.trim()) {
        return `${resultCountLabel(fileCount, 'result')} for "${searchQuery}"`;
    }
    if (subfolderCount === 0) {
        return resultCountLabel(fileCount, 'file');
    }
    return `${resultCountLabel(subfolderCount, 'folder')} · ${resultCountLabel(fileCount, 'file')}`;
}
