import { type Logger } from '#/infra/logger/types';
import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { getEligibleDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { updateDevicePatch } from '#/modules/AudioEngine/useCases';

import {
    needsGrinderNeuralLibraryRestore,
    resolveGrinderImportedNeuralPatch,
    type GrinderImportedNeuralPatchResolution,
} from '../models/GrinderNeuralModelContent';
import { grinderNeuralLibraryStore } from '../stores/grinderNeuralLibraryStore';
import { replaceGrinderProjectParameters } from '../stores/grinderStore';

import { grinderNeuralHydration } from './grinderNeuralHydrationState';
import { restoreGrinderNeuralLibrary } from './restoreGrinderNeuralLibrary';

type HydrateGrinderNeuralModelInput = {
    deviceId: string;
    logger: Pick<Logger, 'warn'>;
    force: boolean;
};

type LiveGrinderTarget = {
    trackId: string;
    deviceId: string;
    parameterValues: Record<string, number>;
};

function readLiveGrinderTarget(deviceId: string): LiveGrinderTarget | null {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return null;
    }
    const parameterValues = getEligibleDeviceParameterValues(deviceId);
    if (!parameterValues) {
        return null;
    }
    return { trackId: target.trackId, deviceId: target.deviceId, parameterValues };
}

function shouldAwaitLibraryRestore(resolved: GrinderImportedNeuralPatchResolution): boolean {
    if (grinderNeuralLibraryStore.value?.hydrated) {
        return false;
    }
    return resolved.status === 'unavailable' || resolved.status === 'none';
}

function applyResolvedHydration(
    live: LiveGrinderTarget,
    resolved: GrinderImportedNeuralPatchResolution,
    force: boolean,
    logger: Pick<Logger, 'warn'>
): void {
    if (resolved.status === 'none') {
        grinderNeuralHydration.clearHydrated(live.deviceId);
        return;
    }
    if (resolved.status === 'unavailable' || resolved.status === 'ambiguous') {
        replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
        const libraryError = grinderNeuralLibraryStore.value?.error;
        const detail = libraryError ? `${resolved.reason}: ${libraryError}` : resolved.reason;
        logger.warn(`Could not hydrate imported Grinder NAM model for ${live.deviceId}: ${detail}`);
        return;
    }
    replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
    if (!force && grinderNeuralHydration.lastHydratedDigest(live.deviceId) === resolved.modelDigest) {
        return;
    }
    grinderNeuralHydration.markHydrated(live.deviceId, resolved.modelDigest);
    updateDevicePatch(live.trackId, live.deviceId, resolved.patch);
}

async function restoreLibraryAndReReadTarget(
    deviceId: string,
    token: { projectEpoch: number; generation: number },
    logger: Pick<Logger, 'warn'>
): Promise<{ live: LiveGrinderTarget; resolved: GrinderImportedNeuralPatchResolution } | null> {
    try {
        await restoreGrinderNeuralLibrary();
    } catch (error) {
        logger.warn(`Failed to restore Grinder neural library for ${deviceId}: ${String(error)}`);
        return null;
    }
    if (!grinderNeuralHydration.isCurrent(deviceId, token)) {
        return null;
    }
    const current = readLiveGrinderTarget(deviceId);
    if (!current || !needsGrinderNeuralLibraryRestore(current.parameterValues)) {
        grinderNeuralHydration.clearHydrated(deviceId);
        return null;
    }
    const resolved = resolveGrinderImportedNeuralPatch(
        current.parameterValues,
        grinderNeuralLibraryStore.value?.entries ?? []
    );
    return { live: current, resolved };
}

/**
 * Hydrate a live Grinder node with its persisted imported `.nam` neural model
 * from project truth without requiring `GrinderPanel` to mount. Restores the
 * neural library from IndexedDB on demand and fences stale async completions
 * across device removal, reload, project switch, or subsequent edits.
 */
export async function hydrateGrinderNeuralModelFromProject({
    deviceId,
    logger,
    force,
}: HydrateGrinderNeuralModelInput): Promise<void> {
    const initial = readLiveGrinderTarget(deviceId);
    if (!initial || !needsGrinderNeuralLibraryRestore(initial.parameterValues)) {
        grinderNeuralHydration.clearHydrated(deviceId);
        return;
    }

    const token = grinderNeuralHydration.begin(deviceId);
    let live = initial;
    let resolved = resolveGrinderImportedNeuralPatch(
        live.parameterValues,
        grinderNeuralLibraryStore.value?.entries ?? []
    );

    if (shouldAwaitLibraryRestore(resolved)) {
        const refreshed = await restoreLibraryAndReReadTarget(deviceId, token, logger);
        if (!refreshed) {
            return;
        }
        live = refreshed.live;
        resolved = refreshed.resolved;
    }

    if (!grinderNeuralHydration.isCurrent(deviceId, token)) {
        return;
    }
    applyResolvedHydration(live, resolved, force, logger);
}
