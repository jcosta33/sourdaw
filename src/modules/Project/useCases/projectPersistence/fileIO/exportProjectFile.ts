import { logger } from '#/infra/logger/appLogger';
import { isAudioExportTooLargeError, openCachedAudioBufferExport } from '#/modules/AudioEngine/useCases';
import { agentProjectRepairStateStore, branchStore } from '#/modules/CrdtDocument/stores';
import { settledProjectRevisionMatchesLiveIgnoringSaveWrites } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { downloadProjectFile } from '../../../repositories/project/downloadProjectFile';
import { ProjectFileTooLargeError } from '../../../repositories/project/serializeProjectFile';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { captureExternalPluginStates } from '../saveProject/captureExternalPluginStates';
import { pluginStateEditCount } from '../saveProject/pluginStateEditCount';

import { captureProjectSnapshot, type ProjectSnapshot } from './captureProjectSnapshot';
import { embedProjectAudio } from './embedProjectAudio';
import { buildProjectOriginalMediaArchive, type ProjectDataWithOriginalMedia } from './projectOriginalMediaArchive';

type ExportRefusal = 'load-failed' | 'not-ready' | 'needs-repair' | 'project-changed' | 'too-large' | 'failed';

const REFUSAL_MESSAGES: Record<ExportRefusal, string> = {
    'load-failed': 'Project not exported — it did not load completely. Reload and try again.',
    'not-ready': 'Project not exported — it is still loading. Try again in a moment.',
    'needs-repair': 'Project not exported — the project needs repair first.',
    'project-changed': 'Project not exported — another project or branch was opened before the file was ready.',
    'too-large': 'Project not exported — it holds too much audio for one project file.',
    failed: 'Failed to export project',
};

type PackedProject = {
    status: 'packed';
    data: ProjectDataWithOriginalMedia;
    missingBufferCount: number;
    snapshotRevision: string;
    selection: OpenSelection;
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

type Refused = { status: 'refused'; reason: ExportRefusal };

/** How an export ended. `refused` is every ending that shows an error. */
type ExportProjectFileOutcome = 'written' | 'cancelled' | 'refused';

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

function reportRefusal(reason: ExportRefusal): 'refused' {
    notifyUser(REFUSAL_MESSAGES[reason], 'error');
    return 'refused';
}

/** Why the open stores are not the project that was asked for, read right before the snapshot. */
function refusalBeforeSnapshot(selection: OpenSelection): ExportRefusal | null {
    // A load that failed halfway leaves emptied stores under the old name.
    // Checked first, because a failed replacement can leave `loading` set.
    if (projectLoadFailureStore.value !== null) {
        return 'load-failed';
    }
    // A switch replaces the documents before it hydrates the stores, so a
    // snapshot taken in between could hold an emptied project.
    if (projectStore.value?.loading) {
        return 'not-ready';
    }
    if (!isStillOpen(selection)) {
        return 'project-changed';
    }
    return null;
}

/**
 * Pack the audio and original media of a snapshot. Edits, saves and synced
 * changes made meanwhile neither stop it nor reach it; opening another project
 * or branch, or the project going into repair, does.
 */
async function packSnapshot(snapshot: ProjectSnapshot, selection: OpenSelection): Promise<PackedProject | Refused> {
    function interruption(): ExportRefusal | null {
        if (agentProjectRepairStateStore.value !== null) {
            return 'needs-repair';
        }
        if (!isStillOpen(selection)) {
            return 'project-changed';
        }
        return null;
    }
    // Both taken before the first await: the audio as it is now, and a copy of
    // the project that no later write to a live store can reach.
    const audio = openCachedAudioBufferExport({ bufferIds: [...snapshot.audioBufferIds] });
    try {
        const detached = { ...snapshot, data: structuredClone(snapshot.data) };
        const { data, missingBufferCount } = embedProjectAudio(detached, await audio.exportBuffers());
        const archive = await buildProjectOriginalMediaArchive(data, () => interruption() === null);
        const reason = interruption();
        if (reason) {
            return { status: 'refused', reason };
        }
        return {
            status: 'packed',
            data: archive,
            missingBufferCount,
            snapshotRevision: snapshot.snapshotRevision,
            selection,
        };
    } catch (error) {
        const reason = interruption();
        if (reason) {
            return { status: 'refused', reason };
        }
        throw error;
    } finally {
        audio.release();
    }
}

/** Whether the open project moved on from the snapshot. A save's own writes do
 * not count, and another project being open says nothing about this one. */
function editedSinceSnapshot(packed: PackedProject): boolean {
    return (
        isStillOpen(packed.selection) && !settledProjectRevisionMatchesLiveIgnoringSaveWrites(packed.snapshotRevision)
    );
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
    try {
        const pluginEditsAtCapture = pluginStateEditCount.read();
        const everyPluginCaptured = await captureEveryPluginState();

        const refusal = refusalBeforeSnapshot(selection);
        if (refusal) {
            return reportRefusal(refusal);
        }
        const capture = captureProjectSnapshot();
        if (capture.status === 'refused') {
            return reportRefusal(capture.reason === 'changed' ? 'project-changed' : capture.reason);
        }
        const packed = await packSnapshot(capture.snapshot, selection);
        if (packed.status === 'refused') {
            return reportRefusal(packed.reason);
        }
        const editedWhilePacking = editedSinceSnapshot(packed);

        const outcome = await downloadProjectFile({
            data: packed.data,
            shouldWrite: () => agentProjectRepairStateStore.value === null,
        });
        if (outcome.status === 'cancelled') {
            return 'cancelled';
        }
        if (outcome.status === 'rejected-stale') {
            return reportRefusal('needs-repair');
        }
        announceWritten({
            fileName: outcome.fileName,
            missingBufferCount: packed.missingBufferCount,
            unavailableOriginalCount: packed.data.originalMedia.unavailable.length,
            everyPluginCaptured,
            pluginEditedDuringExport: pluginStateEditCount.read() !== pluginEditsAtCapture,
            editedDuringExport: editedWhilePacking || editedSinceSnapshot(packed),
        });
        return 'written';
    } catch (error) {
        logger.error(new Error('Project export failed', { cause: error }));
        const tooLarge = error instanceof ProjectFileTooLargeError || isAudioExportTooLargeError(error);
        return reportRefusal(tooLarge ? 'too-large' : 'failed');
    }
}
