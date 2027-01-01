import { listRecoverableRecordings } from '#/modules/AudioEngine/useCases';
import { getSettledProjectId, projectStore } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    recoveredRecordingsScanState,
    recoveredRecordingsStore,
    type RecoverableRecordingTakeItem,
} from '../../stores/recoveredRecordingsStore';

/**
 * Scan OPFS for unlocked crash-recovered takes belonging to `projectId` and
 * publish them to `recoveredRecordingsStore` if the scan is still current.
 */
export async function scanRecoverableRecordings(
    projectId: string | null,
    options?: { silent?: boolean }
): Promise<RecoverableRecordingTakeItem[]> {
    const generation = ++recoveredRecordingsScanState.generation;
    const previousState = recoveredRecordingsStore.value;
    const hadTakesForProject =
        previousState !== null && previousState.projectId === projectId && previousState.takes.length > 0;
    const takes = await listRecoverableRecordings(projectId);
    if (recoveredRecordingsScanState.generation !== generation) {
        return [];
    }
    const currentProjectId = getSettledProjectId() ?? null;
    if (currentProjectId !== projectId || projectStore.value?.loading) {
        return [];
    }
    recoveredRecordingsStore.set({ projectId, takes });
    if (!options?.silent && takes.length > 0 && !hadTakesForProject) {
        const countLabel =
            takes.length === 1
                ? '1 unfinished recording was found from a previous session.'
                : `${String(takes.length)} unfinished recordings were found from a previous session.`;
        notifyUser(`${countLabel} Recover or discard it from the project bar.`, 'warning');
    }
    return takes;
}
