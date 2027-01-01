import { listRecoverableRecordings } from '#/modules/AudioEngine/useCases';
import { getSettledProjectId, projectStore } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    recoveredRecordingsScanState,
    recoveredRecordingsStore,
    type RecoverableRecordingTakeItem,
} from '../../stores/recoveredRecordingsStore';

function notifyFoundRecoverableTakes({
    count,
    hadTakesForProject,
    silent,
}: {
    count: number;
    hadTakesForProject: boolean;
    silent: boolean;
}): void {
    if (silent || count === 0 || hadTakesForProject) {
        return;
    }
    let countLabel = `${String(count)} unfinished recordings were found from a previous session.`;
    if (count === 1) {
        countLabel = '1 unfinished recording was found from a previous session.';
    }
    notifyUser(`${countLabel} Recover or discard it from the project bar.`, 'warning');
}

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
    notifyFoundRecoverableTakes({ count: takes.length, hadTakesForProject, silent: options?.silent === true });
    return takes;
}
