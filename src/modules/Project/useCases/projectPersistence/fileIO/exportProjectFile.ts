import { logger } from '#/infra/logger/appLogger';
import { openCachedAudioBufferExport } from '#/modules/AudioEngine/useCases';
import { agentProjectRepairStateStore, branchStore } from '#/modules/CrdtDocument/stores';
import {
    exportRootCrdtDocument,
    getBranchesLostOnReplacement,
    settledProjectRevisionMatchesLiveIgnoringSaveWrites,
} from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isCanonicalProjectId, type ProjectData } from '../../../models/ProjectData';
import { isProjectFileTooLargeError } from '../../../models/ProjectFileTooLargeError';
import { projectOriginalMediaPort, type CapturedProjectOriginals } from '../../../ports/projectOriginalMediaPort';
import {
    downloadProjectFile,
    type DownloadProjectFileOutcome,
} from '../../../repositories/project/downloadProjectFile';
import { writePortableProjectBundle } from '../../../repositories/project/portableProjectBundleWriter';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { captureExternalPluginStates } from '../saveProject/captureExternalPluginStates';
import { pluginStateEditCount } from '../saveProject/pluginStateEditCount';

import { captureProjectSnapshot, type ProjectSnapshot } from './captureProjectSnapshot';
import { formatProjectExportTooLargeMessage } from './formatProjectExportTooLargeMessage';

type ExportRefusal = 'load-failed' | 'not-ready' | 'needs-repair' | 'project-changed' | 'failed';

const REFUSAL_MESSAGES: Record<ExportRefusal, string> = {
    'load-failed': 'Project not exported — it did not load completely. Reload and try again.',
    'not-ready': 'Project not exported — it is still loading. Try again in a moment.',
    'needs-repair': 'Project not exported — the project needs repair first.',
    'project-changed': 'Project not exported — another project or branch was opened before the file was ready.',
    failed: 'Failed to export project',
};

/**
 * The project and branch open here, which is what an export is of. Documents a
 * peer adds or removes move the document-set identity but none of these.
 */
type OpenSelection = Readonly<{
    projectId: string | undefined;
    createdAt: number | undefined;
    branchId: string | undefined;
}>;

function captureOpenSelection(): OpenSelection {
    return {
        projectId: projectStore.value?.projectId,
        createdAt: projectStore.value?.createdAt,
        branchId: branchStore.value?.activeBranchId,
    };
}

function isStillOpen(selection: OpenSelection): boolean {
    const open = captureOpenSelection();
    return (
        open.projectId === selection.projectId &&
        open.createdAt === selection.createdAt &&
        open.branchId === selection.branchId
    );
}

/** How an export ended. `refused` is every ending that shows an error. */
export type ExportProjectFileOutcome = 'written' | 'cancelled' | 'refused';

/**
 * Whether the open session is still the project the export is of and is ready
 * to be read. Ordinary edits, saves, autosaves and synced document changes
 * move none of these and never stop an export.
 */
function readExportRefusal(selection: OpenSelection): ExportRefusal | null {
    // A load that failed halfway leaves emptied stores under the old name.
    // Checked first, because a failed replacement can leave `loading` set.
    if (projectLoadFailureStore.value !== null) {
        return 'load-failed';
    }
    const project = projectStore.value;
    if (!project || project.loading !== false || project.identityMigrationPending === true) {
        return 'not-ready';
    }
    if (!isCanonicalProjectId(project.projectId)) {
        return 'not-ready';
    }
    if (!isStillOpen(selection)) {
        return 'project-changed';
    }
    if (agentProjectRepairStateStore.value !== null) {
        return 'needs-repair';
    }
    return null;
}

function reportRefusal(reason: ExportRefusal): 'refused' {
    notifyUser(REFUSAL_MESSAGES[reason], 'error');
    return 'refused';
}

/**
 * Capture live native plugin state into project truth first, so an export that
 * happens without a prior save still ships the current host chunk rather than a
 * stale or empty one (PH-3; matches saveProject). False when a loaded plugin's
 * current state may be missing from the file.
 */
async function captureEveryPluginState(): Promise<boolean> {
    try {
        const capture = await captureExternalPluginStates();
        return capture.rejectedPlugins.length === 0;
    } catch (error) {
        logger.warn('[exportProjectFile] Native plugin state capture failed:', error);
        return false;
    }
}

/** The root document bytes as they are at the snapshot turn, copied so no
 * later encode or mutation can reach the file's copy. */
function captureSnapshotRootDocument(): Uint8Array | null {
    const bytes = exportRootCrdtDocument();
    return bytes === null ? null : bytes.slice();
}

type OpenedAudioExport = ReturnType<typeof openCachedAudioBufferExport>;
type CapturedAudioBuffers = Awaited<ReturnType<OpenedAudioExport['exportBuffers']>>;

type PreparedProjectExport = {
    snapshot: ProjectSnapshot;
    projectId: string;
    pluginEditsAtCapture: number;
    everyPluginCaptured: boolean;
    rootDocumentBytes: Uint8Array | null;
    originalHashes: string[];
    audioExport: OpenedAudioExport;
    activeBranchName: string;
    otherBranchCount: number;
};

type ProjectExportStart = PreparedProjectExport | { outcome: ExportProjectFileOutcome };

type DownloadResolution = { outcome: ExportProjectFileOutcome } | { fileName: string };

type WrittenExport = {
    fileName: string;
    missingBufferCount: number;
    unavailableOriginalCount: number;
    everyPluginCaptured: boolean;
    pluginEditedDuringExport: boolean;
    editedDuringExport: boolean;
    activeBranchName: string;
    otherBranchCount: number;
};

function formatBranchExportWarning(exported: string, written: WrittenExport): string | null {
    if (written.otherBranchCount <= 0) {
        return null;
    }
    const noun = written.otherBranchCount === 1 ? 'branch was' : 'branches were';
    return `${exported}, but only the open branch "${written.activeBranchName}" was exported — ${written.otherBranchCount} other ${noun} not included.`;
}

function collectExportWarnings(exported: string, written: WrittenExport): string[] {
    const { missingBufferCount, unavailableOriginalCount } = written;
    const warnings: string[] = [];
    const branchWarning = formatBranchExportWarning(exported, written);
    if (branchWarning !== null) {
        warnings.push(branchWarning);
    }
    if (missingBufferCount > 0) {
        warnings.push(
            `${exported}, but ${missingBufferCount} audio file${missingBufferCount > 1 ? 's' : ''} could not be bundled — the project may not play back correctly on another machine.`
        );
    }
    if (!written.everyPluginCaptured) {
        warnings.push(
            `${exported}, but the latest state of one or more plugins could not be read — the file holds their last captured state.`
        );
    } else if (written.pluginEditedDuringExport) {
        warnings.push(
            `${exported}, but one or more plugins reported changes during export — the file may contain an earlier plugin state.`
        );
    }
    if (unavailableOriginalCount > 0) {
        const playable = missingBufferCount === 0 ? 'playable audio is included, but ' : '';
        const plural = unavailableOriginalCount === 1 ? '' : 's';
        warnings.push(
            `${exported} with ${unavailableOriginalCount} unavailable original audio file${plural} — ${playable}the original source files cannot be recovered from this export.`
        );
    }
    return warnings;
}

function announceWritten(written: WrittenExport): void {
    const exported = `Project exported to "${written.fileName}"`;
    const warnings = collectExportWarnings(exported, written);
    const changes = written.editedDuringExport
        ? ' Changes made during the export are not in it — the file holds the project from when the export began.'
        : '';
    const [first, ...others] = warnings;
    if (first === undefined) {
        // Export serializes the project document, including Setlist and committed
        // Loop Station pads and their audio; live Loop Station setup and runtime
        // settings are session-only and must not be implied as included.
        notifyUser(
            `${exported}. Committed Loop Station pads and their audio are included; live Loop Station setup and runtime settings are not.${changes}`,
            'info'
        );
        return;
    }
    notifyUser(`${first}${changes}`, 'warning');
    for (const warning of others) {
        notifyUser(warning, 'warning');
    }
}

function resolveExportBranchSummary(): { activeBranchName: string; otherBranchCount: number } {
    const branchLoss = getBranchesLostOnReplacement();
    if (branchLoss.kept) {
        return { activeBranchName: branchLoss.kept.name, otherBranchCount: branchLoss.lost.length };
    }
    const branchState = branchStore.value;
    const activeBranch = branchState?.branches.find((branch) => branch.branchId === branchState.activeBranchId);
    return {
        activeBranchName: activeBranch?.name ?? 'Main',
        otherBranchCount: branchLoss.lost.length,
    };
}

async function prepareProjectExport(
    selection: OpenSelection,
    onAudioExportOpened: (release: () => void) => void
): Promise<ProjectExportStart> {
    const refusalAtStart = readExportRefusal(selection);
    if (refusalAtStart) {
        return { outcome: reportRefusal(refusalAtStart) };
    }

    const pluginEditsAtCapture = pluginStateEditCount.read();
    const everyPluginCaptured = await captureEveryPluginState();

    const refusalBeforeSnapshot = readExportRefusal(selection);
    if (refusalBeforeSnapshot) {
        return { outcome: reportRefusal(refusalBeforeSnapshot) };
    }

    // One synchronous turn: the complete project state, the root document
    // bytes, and the audio pins all belong to the same instant. After this
    // the export is of the snapshot, not of the live project.
    const snapshot = captureProjectSnapshot();
    if (!snapshot) {
        return { outcome: reportRefusal(readExportRefusal(selection) ?? 'not-ready') };
    }
    const projectId = snapshot.data.meta.projectId;
    if (!projectId) {
        logger.error(new Error('Project export has no stable project identity'));
        return { outcome: reportRefusal('failed') };
    }

    const { activeBranchName, otherBranchCount } = resolveExportBranchSummary();

    const rootDocumentBytes = captureSnapshotRootDocument();
    const audioExport = openCachedAudioBufferExport({ bufferIds: [...snapshot.audioBufferIds] });
    onAudioExportOpened(audioExport.release);
    const originalHashes = collectProjectOriginalHashes(snapshot.data);
    return {
        snapshot,
        projectId,
        pluginEditsAtCapture,
        everyPluginCaptured,
        rootDocumentBytes,
        originalHashes,
        audioExport,
        activeBranchName,
        otherBranchCount,
    };
}

function resolveCapturedAudioForExport(
    snapshot: ProjectSnapshot,
    capturedAudio: CapturedAudioBuffers
): { audioBuffers: CapturedAudioBuffers; missingBufferIds: string[] } {
    const resolvedAudioBufferIds = new Set(Object.keys(capturedAudio));
    for (const id of snapshot.freezeOnlyBufferIds) {
        if (!resolvedAudioBufferIds.has(id)) {
            continue;
        }
        const buffer = capturedAudio[id];
        if (buffer) {
            capturedAudio[id] = { ...buffer, freezeProjectId: snapshot.data.meta.createdAt };
        }
    }
    const missingBufferIds = snapshot.audioBufferIds.filter((id) => !resolvedAudioBufferIds.has(id));
    return { audioBuffers: capturedAudio, missingBufferIds };
}

async function captureOriginalMediaForExport(
    selection: OpenSelection,
    projectId: string,
    originalHashes: readonly string[]
): Promise<CapturedProjectOriginals> {
    if (originalHashes.length === 0) {
        return { media: new Map<string, Blob>(), unavailable: [] };
    }
    return projectOriginalMediaPort.capture(projectId, originalHashes, () => readExportRefusal(selection) === null);
}

type DownloadProjectExportInput = {
    selection: OpenSelection;
    snapshot: ProjectSnapshot;
    projectId: string;
    audioBuffers: CapturedAudioBuffers;
    missingBufferIds: readonly string[];
    originals: CapturedProjectOriginals;
    rootDocumentBytes: Uint8Array | null;
};

function downloadProjectExport({
    selection,
    snapshot,
    projectId,
    audioBuffers,
    missingBufferIds,
    originals,
    rootDocumentBytes,
}: DownloadProjectExportInput): Promise<DownloadProjectFileOutcome> {
    return downloadProjectFile({
        projectName: snapshot.data.meta.name,
        shouldWrite: () => readExportRefusal(selection) === null,
        writeBundle: async (sink, checkContinue) => {
            await writePortableProjectBundle({
                projectId,
                snapshot: snapshot.data,
                audioBuffers,
                missingBufferIds,
                originalMedia: originals.media,
                unavailableOriginals: originals.unavailable,
                rootDocumentBytes,
                sink,
                checkContinue,
            });
        },
    });
}

function resolveDownloadOutcome(selection: OpenSelection, outcome: DownloadProjectFileOutcome): DownloadResolution {
    if (outcome.status === 'cancelled') {
        return { outcome: 'cancelled' };
    }
    if (outcome.status === 'rejected-stale') {
        return { outcome: reportRefusal(readExportRefusal(selection) ?? 'failed') };
    }
    return { fileName: outcome.fileName };
}

function wasProjectEditedDuringExport(selection: OpenSelection, snapshotRevision: string): boolean {
    if (!isStillOpen(selection)) {
        return true;
    }
    try {
        return !settledProjectRevisionMatchesLiveIgnoringSaveWrites(snapshotRevision);
    } catch (error) {
        logger.warn('[exportProjectFile] Could not confirm the written file still matches this project:', error);
        return true;
    }
}

function finalizeWrittenExport(input: {
    selection: OpenSelection;
    snapshotRevision: string;
    fileName: string;
    missingBufferCount: number;
    unavailableOriginalCount: number;
    everyPluginCaptured: boolean;
    pluginEditsAtCapture: number;
    activeBranchName: string;
    otherBranchCount: number;
}): 'written' {
    const editedDuringExport = wasProjectEditedDuringExport(input.selection, input.snapshotRevision);
    announceWritten({
        fileName: input.fileName,
        missingBufferCount: input.missingBufferCount,
        unavailableOriginalCount: input.unavailableOriginalCount,
        everyPluginCaptured: input.everyPluginCaptured,
        pluginEditedDuringExport: pluginStateEditCount.read() !== input.pluginEditsAtCapture,
        editedDuringExport,
        activeBranchName: input.activeBranchName,
        otherBranchCount: input.otherBranchCount,
    });
    return 'written';
}

function isStorageSpaceError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    if (error.name === 'QuotaExceededError') {
        return true;
    }
    if ('code' in error && error.code === 'ENOSPC') {
        return true;
    }
    return /\bENOSPC\b|no space left on device|not enough space on the disk|quota exceeded|disk full|storage full/i.test(
        error.message
    );
}

function reportExportFailure(input: {
    selection: OpenSelection;
    error: unknown;
    snapshotData?: ProjectData;
    exportedAudioBuffers?: CapturedAudioBuffers;
    exportedOriginalMedia?: ReadonlyMap<string, Blob>;
    exportedRootDocumentBytes?: Uint8Array | null;
}): 'refused' {
    const refusal = readExportRefusal(input.selection);
    if (refusal) {
        return reportRefusal(refusal);
    }
    logger.error(new Error('Project export failed', { cause: input.error }));
    const isDiskSpaceError = isStorageSpaceError(input.error);
    if (isProjectFileTooLargeError(input.error) || isDiskSpaceError) {
        notifyUser(
            formatProjectExportTooLargeMessage({
                error: input.error,
                isDiskSpaceError,
                snapshot: input.snapshotData,
                audioBuffers: input.exportedAudioBuffers,
                originalMedia: input.exportedOriginalMedia,
                rootDocumentBytes: input.exportedRootDocumentBytes,
            }),
            'error'
        );
        return 'refused';
    }
    return reportRefusal('failed');
}

export async function exportProjectFile(): Promise<ExportProjectFileOutcome> {
    const selection = captureOpenSelection();
    let releaseAudioReads: (() => void) | undefined;
    let snapshotData: ProjectData | undefined;
    let exportedAudioBuffers: CapturedAudioBuffers | undefined;
    let exportedOriginalMedia: ReadonlyMap<string, Blob> | undefined;
    let exportedRootDocumentBytes: Uint8Array | null | undefined;
    try {
        const start = await prepareProjectExport(selection, (release) => {
            releaseAudioReads = release;
        });
        if ('outcome' in start) {
            return start.outcome;
        }
        snapshotData = start.snapshot.data;
        exportedRootDocumentBytes = start.rootDocumentBytes;

        const capturedAudio = await start.audioExport.exportBuffers();
        const refusedAfterAudio = readExportRefusal(selection);
        if (refusedAfterAudio) {
            return reportRefusal(refusedAfterAudio);
        }
        const { audioBuffers, missingBufferIds } = resolveCapturedAudioForExport(start.snapshot, capturedAudio);
        exportedAudioBuffers = audioBuffers;

        const originals = await captureOriginalMediaForExport(selection, start.projectId, start.originalHashes);
        const refusedAfterOriginals = readExportRefusal(selection);
        if (refusedAfterOriginals) {
            return reportRefusal(refusedAfterOriginals);
        }
        exportedOriginalMedia = originals.media;

        const outcome = await downloadProjectExport({
            selection,
            snapshot: start.snapshot,
            projectId: start.projectId,
            audioBuffers,
            missingBufferIds,
            originals,
            rootDocumentBytes: start.rootDocumentBytes,
        });
        const download = resolveDownloadOutcome(selection, outcome);
        if ('outcome' in download) {
            return download.outcome;
        }

        return finalizeWrittenExport({
            selection,
            snapshotRevision: start.snapshot.snapshotRevision,
            fileName: download.fileName,
            missingBufferCount: missingBufferIds.length,
            unavailableOriginalCount: originals.unavailable.length,
            everyPluginCaptured: start.everyPluginCaptured,
            pluginEditsAtCapture: start.pluginEditsAtCapture,
            activeBranchName: start.activeBranchName,
            otherBranchCount: start.otherBranchCount,
        });
    } catch (error) {
        return reportExportFailure({
            selection,
            error,
            snapshotData,
            exportedAudioBuffers,
            exportedOriginalMedia,
            exportedRootDocumentBytes,
        });
    } finally {
        releaseAudioReads?.();
    }
}
