import { logger } from '#/infra/logger/appLogger';
import { openCachedAudioBufferExport } from '#/modules/AudioEngine/useCases';
import { agentProjectRepairStateStore, branchStore } from '#/modules/CrdtDocument/stores';
import {
    exportRootCrdtDocument,
    settledProjectRevisionMatchesLiveIgnoringSaveWrites,
} from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isCanonicalProjectId } from '../../../models/ProjectData';
import { isProjectFileTooLargeError } from '../../../models/ProjectFileTooLargeError';
import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { downloadProjectFile } from '../../../repositories/project/downloadProjectFile';
import { writePortableProjectBundle } from '../../../repositories/project/portableProjectBundleWriter';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { captureExternalPluginStates } from '../saveProject/captureExternalPluginStates';
import { pluginStateEditCount } from '../saveProject/pluginStateEditCount';

import { captureProjectSnapshot } from './captureProjectSnapshot';

type ExportRefusal = 'load-failed' | 'not-ready' | 'needs-repair' | 'project-changed' | 'too-large' | 'failed';

const REFUSAL_MESSAGES: Record<ExportRefusal, string> = {
    'load-failed': 'Project not exported — it did not load completely. Reload and try again.',
    'not-ready': 'Project not exported — it is still loading. Try again in a moment.',
    'needs-repair': 'Project not exported — the project needs repair first.',
    'project-changed': 'Project not exported — another project or branch was opened before the file was ready.',
    'too-large': 'Project not exported — it holds too much audio for one project file.',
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

type WrittenExport = {
    fileName: string;
    missingBufferCount: number;
    unavailableOriginalCount: number;
    everyPluginCaptured: boolean;
    pluginEditedDuringExport: boolean;
    editedDuringExport: boolean;
};

function announceWritten(written: WrittenExport): void {
    const { fileName, missingBufferCount, unavailableOriginalCount } = written;
    const exported = `Project exported to "${fileName}"`;
    const warnings: string[] = [];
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
        warnings.push(
            `${exported} with ${unavailableOriginalCount} unavailable original audio file${unavailableOriginalCount === 1 ? '' : 's'} — ${missingBufferCount === 0 ? 'playable audio is included, but ' : ''}the original source files cannot be recovered from this export.`
        );
    }
    const changes = written.editedDuringExport
        ? ' Changes made during the export are not in it — the file holds the project from when the export began.'
        : '';
    const [first, ...others] = warnings;
    if (first === undefined) {
        // Export serializes the project document; the Setlist and Loop Station
        // setups are in-memory live-session state and must not be implied as included.
        notifyUser(
            `${exported}. Setlist and Loop Station setups are not included in the exported project file — they stay in this live session only.${changes}`,
            'info'
        );
        return;
    }
    notifyUser(`${first}${changes}`, 'warning');
    for (const warning of others) {
        notifyUser(warning, 'warning');
    }
}

export async function exportProjectFile(): Promise<ExportProjectFileOutcome> {
    const selection = captureOpenSelection();
    let releaseAudioReads: (() => void) | undefined;
    try {
        const refusalAtStart = readExportRefusal(selection);
        if (refusalAtStart) {
            return reportRefusal(refusalAtStart);
        }

        const pluginEditsAtCapture = pluginStateEditCount.read();
        const everyPluginCaptured = await captureEveryPluginState();

        const refusalBeforeSnapshot = readExportRefusal(selection);
        if (refusalBeforeSnapshot) {
            return reportRefusal(refusalBeforeSnapshot);
        }

        // One synchronous turn: the complete project state, the root document
        // bytes, and the audio pins all belong to the same instant. After this
        // the export is of the snapshot, not of the live project.
        const snapshot = captureProjectSnapshot();
        if (!snapshot) {
            return reportRefusal(readExportRefusal(selection) ?? 'not-ready');
        }
        const projectId = snapshot.data.meta.projectId;
        if (!projectId) {
            logger.error(new Error('Project export has no stable project identity'));
            return reportRefusal('failed');
        }
        const rootDocumentBytes = captureSnapshotRootDocument();
        const audioExport = openCachedAudioBufferExport({ bufferIds: [...snapshot.audioBufferIds] });
        releaseAudioReads = audioExport.release;
        const originalHashes = collectProjectOriginalHashes(snapshot.data);

        const capturedAudio = await audioExport.exportBuffers();
        const refusedAfterAudio = readExportRefusal(selection);
        if (refusedAfterAudio) {
            return reportRefusal(refusedAfterAudio);
        }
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

        let originals: Awaited<ReturnType<typeof projectOriginalMediaPort.capture>> = {
            media: new Map(),
            unavailable: [],
        };
        if (originalHashes.length > 0) {
            originals = await projectOriginalMediaPort.capture(
                projectId,
                originalHashes,
                () => readExportRefusal(selection) === null
            );
        }
        const refusedAfterOriginals = readExportRefusal(selection);
        if (refusedAfterOriginals) {
            return reportRefusal(refusedAfterOriginals);
        }

        const outcome = await downloadProjectFile({
            projectName: snapshot.data.meta.name,
            shouldWrite: () => readExportRefusal(selection) === null,
            writeBundle: async (sink, checkContinue) => {
                await writePortableProjectBundle({
                    projectId,
                    snapshot: snapshot.data,
                    audioBuffers: capturedAudio,
                    missingBufferIds,
                    originalMedia: originals.media,
                    unavailableOriginals: originals.unavailable,
                    rootDocumentBytes,
                    sink,
                    checkContinue,
                });
            },
        });
        if (outcome.status === 'cancelled') {
            return 'cancelled';
        }
        if (outcome.status === 'rejected-stale') {
            return reportRefusal(readExportRefusal(selection) ?? 'failed');
        }

        let editedDuringExport = false;
        if (isStillOpen(selection)) {
            try {
                editedDuringExport = !settledProjectRevisionMatchesLiveIgnoringSaveWrites(snapshot.snapshotRevision);
            } catch (error) {
                logger.warn(
                    '[exportProjectFile] Could not confirm the written file still matches this project:',
                    error
                );
                editedDuringExport = true;
            }
        }
        announceWritten({
            fileName: outcome.fileName,
            missingBufferCount: missingBufferIds.length,
            unavailableOriginalCount: originals.unavailable.length,
            everyPluginCaptured,
            pluginEditedDuringExport: pluginStateEditCount.read() !== pluginEditsAtCapture,
            editedDuringExport,
        });
        return 'written';
    } catch (error) {
        const refusal = readExportRefusal(selection);
        if (refusal) {
            return reportRefusal(refusal);
        }
        logger.error(new Error('Project export failed', { cause: error }));
        return reportRefusal(isProjectFileTooLargeError(error) ? 'too-large' : 'failed');
    } finally {
        releaseAudioReads?.();
    }
}
