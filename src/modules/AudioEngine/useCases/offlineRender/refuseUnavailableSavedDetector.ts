import { createExportError } from '../../errors/ExportError';

import { type ResolvedSavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';

/**
 * Refuses offline rendering when a contributing track relies on a saved hosted
 * detector route that cannot be rendered on the selected backend.
 */
export function refuseUnavailableSavedDetector(
    activeSavedDetector: ResolvedSavedOfflineDetectorRoute,
    loadedInstanceIds: ReadonlySet<string>,
    reason: string
): never {
    const instanceId = activeSavedDetector.targetDevice.externalInstanceId;
    if (!instanceId || !loadedInstanceIds.has(instanceId)) {
        throw createExportError(
            `Audio export cannot render saved ${activeSavedDetector.format} detector route on ` +
                `"${activeSavedDetector.targetTrack.name}" because hosted plugin ` +
                `"${activeSavedDetector.targetDevice.name}" is not loaded.`
        );
    }
    throw createExportError(
        `Audio export cannot render saved ${activeSavedDetector.format} detector route on ` +
            `"${activeSavedDetector.targetTrack.name}": ${reason}`
    );
}
