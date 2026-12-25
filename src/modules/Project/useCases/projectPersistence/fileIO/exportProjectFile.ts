import { logger } from '#/infra/logger/appLogger';
import { captureCachedAudioBuffersForExport } from '#/modules/AudioEngine/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { captureProjectRevision, exportRootCrdtDocument } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { downloadProjectFile } from '../../../repositories/project/downloadProjectFile';
import { writePortableProjectBundle } from '../../../repositories/project/portableProjectBundleWriter';
import { collectProjectAllBufferIds } from '../helpers/collectProjectAllBufferIds';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { type HydratableProjectData, type HydratableProjectTrack } from '../helpers/isHydratableProjectData';
import { captureExternalPluginStates } from '../saveProject/captureExternalPluginStates';
import { pluginStateEditCount } from '../saveProject/pluginStateEditCount';

import { buildProjectData } from './buildProjectData';

function classifyBufferOwnership(data: HydratableProjectData): {
    frozenBufferIds: Set<string>;
    ordinaryBufferIds: Set<string>;
} {
    const frozenBufferIds = new Set<string>();
    const ordinaryBufferIds = new Set<string>();
    const visit = (tracks: readonly HydratableProjectTrack[]): void => {
        for (const track of tracks) {
            const frozenBufferId = track.freezeState?.frozenBufferId ?? track.frozenBufferId;
            if (frozenBufferId) {
                frozenBufferIds.add(frozenBufferId);
            }
            for (const clip of [
                ...track.clips,
                ...(track.alternatives ?? []).flatMap((alternative) => alternative.clips),
            ]) {
                const bufferId = clip.bufferId ?? clip.audioBufferId;
                if (bufferId) {
                    ordinaryBufferIds.add(bufferId);
                }
            }
        }
    };
    visit(data.arrangement.tracks);
    for (const arrangement of data.arrangements ?? []) {
        visit(arrangement.tracks?.tracks ?? []);
    }
    return { frozenBufferIds, ordinaryBufferIds };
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

export async function exportProjectFile(): Promise<void> {
    const pluginEditsAtCapture = pluginStateEditCount.read();
    const everyPluginCaptured = await captureEveryPluginState();
    const built = await buildProjectData({ includeAudioBuffers: false });
    if (!built) {
        return;
    }

    const { data, snapshotRevision } = built;
    const projectId = data.meta.projectId;
    if (!projectId) {
        logger.error(new Error('Project export has no stable project identity'));
        notifyUser('Failed to export project', 'error');
        return;
    }

    const isSnapshotCurrent = (): boolean =>
        agentProjectRepairStateStore.value === null && captureProjectRevision() === snapshotRevision;

    if (!isSnapshotCurrent()) {
        return;
    }

    const allBufferIds = collectProjectAllBufferIds(data);
    const { frozenBufferIds, ordinaryBufferIds } = classifyBufferOwnership(data);
    let capturedAudio: Awaited<ReturnType<typeof captureCachedAudioBuffersForExport>>;
    try {
        capturedAudio =
            allBufferIds.length > 0 ? await captureCachedAudioBuffersForExport({ bufferIds: allBufferIds }) : {};
    } catch (error) {
        logger.error(new Error('Project export failed', { cause: error }));
        notifyUser('Failed to export project', 'error');
        return;
    }
    if (!isSnapshotCurrent()) {
        return;
    }

    for (const id of frozenBufferIds) {
        const buffer = capturedAudio[id];
        if (buffer && !ordinaryBufferIds.has(id)) {
            capturedAudio[id] = { ...buffer, freezeProjectId: data.meta.createdAt };
        }
    }
    const missingBufferIds = allBufferIds.filter((id) => !(id in capturedAudio));

    try {
        const rootDocumentBytes = exportRootCrdtDocument();
        if (!isSnapshotCurrent()) {
            throw new Error('Project changed during document export');
        }

        const originalHashes = collectProjectOriginalHashes(data);
        const originals =
            originalHashes.length > 0
                ? await projectOriginalMediaPort.capture(projectId, originalHashes, isSnapshotCurrent)
                : { media: new Map<string, Blob>(), unavailable: [] as string[] };
        if (!isSnapshotCurrent()) {
            throw new Error('Project changed during original media export');
        }

        const outcome = await downloadProjectFile({
            projectName: data.meta.name,
            shouldWrite: () => agentProjectRepairStateStore.value === null,
            writeBundle: async (sink, checkContinue) => {
                await writePortableProjectBundle({
                    projectId,
                    snapshot: data,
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
        if (outcome !== 'written') {
            return;
        }

        const missingBufferCount = missingBufferIds.length;
        if (missingBufferCount > 0) {
            notifyUser(
                `${missingBufferCount} audio file${missingBufferCount > 1 ? 's' : ''} could not be bundled with the export — the project may not play back correctly on another machine.`,
                'warning'
            );
        }

        const pluginEditedDuringExport = pluginStateEditCount.read() !== pluginEditsAtCapture;
        if (!everyPluginCaptured) {
            notifyUser(
                'Project exported, but the latest state of one or more plugins could not be read — the file holds their last captured state.',
                'warning'
            );
        } else if (pluginEditedDuringExport) {
            notifyUser(
                'Project exported, but one or more plugins reported changes during export — the file may contain an earlier plugin state.',
                'warning'
            );
        }
        if (originals.unavailable.length > 0) {
            const count = originals.unavailable.length;
            notifyUser(
                `Project exported with ${count} unavailable original audio file${count === 1 ? '' : 's'} — ${missingBufferCount === 0 ? 'playable audio is included, but ' : ''}the original source files cannot be recovered from this export.`,
                'warning'
            );
            return;
        }
        if (missingBufferCount > 0 || !everyPluginCaptured || pluginEditedDuringExport) {
            return;
        }
    } catch (error) {
        logger.error(new Error('Project export failed', { cause: error }));
        notifyUser('Failed to export project', 'error');
        return;
    }
    // Export serializes the project document; the Setlist and Loop Station
    // setups are in-memory live-session state and must not be implied as included.
    notifyUser(
        'Project exported successfully. Setlist and Loop Station setups are not included in the exported project file — they stay in this live session only.',
        'info'
    );
}
