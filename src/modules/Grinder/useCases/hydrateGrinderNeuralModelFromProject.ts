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
    webOnly?: boolean;
};

type LiveGrinderTarget = {
    trackId: string;
    deviceId: string;
    parameterValues: Record<string, number>;
};

function pushNeuralPatch(live: LiveGrinderTarget, patch: Record<string, unknown>, webOnly: boolean): void {
    const args: [string, string, Record<string, unknown>, { webOnly?: boolean }?] = [
        live.trackId,
        live.deviceId,
        patch,
    ];
    if (webOnly) {
        args.push({ webOnly: true });
    }
    updateDevicePatch(...args);
}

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

function readDigestSignature(parameterValues: Readonly<Record<string, number>>): string {
    const words: string[] = [];
    for (let index = 0; index < 4; index += 1) {
        const value = parameterValues[`neuralCustomModelDigest${index}`];
        words.push(typeof value === 'number' && Number.isFinite(value) ? String(value) : '');
    }
    return words.join(',');
}

function reportHydrationIssue(
    live: LiveGrinderTarget,
    reason: string,
    force: boolean,
    logger: Pick<Logger, 'warn'>
): void {
    const libraryError = grinderNeuralLibraryStore.value?.error;
    const detail = libraryError ? `${reason}: ${libraryError}` : reason;
    const issueKey = `${readDigestSignature(live.parameterValues)}::${detail}`;
    if (!force && grinderNeuralHydration.lastIssueKey(live.deviceId) === issueKey) {
        return;
    }
    grinderNeuralHydration.markIssue(live.deviceId, issueKey);
    replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
    logger.warn(`Could not hydrate imported Grinder NAM model for ${live.deviceId}: ${detail}`);
}

function applyResolvedHydration(
    live: LiveGrinderTarget,
    resolved: GrinderImportedNeuralPatchResolution,
    options: { force: boolean; webOnly: boolean; logger: Pick<Logger, 'warn'> }
): void {
    if (resolved.status === 'none') {
        grinderNeuralHydration.clearHydrated(live.deviceId);
        return;
    }
    if (resolved.status === 'unavailable' || resolved.status === 'ambiguous') {
        reportHydrationIssue(live, resolved.reason, options.force, options.logger);
        return;
    }
    if (!options.force && grinderNeuralHydration.lastHydratedDigest(live.deviceId) === resolved.modelDigest) {
        return;
    }
    grinderNeuralHydration.markHydrated(live.deviceId, resolved.modelDigest);
    replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
    pushNeuralPatch(live, resolved.patch, options.webOnly);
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

function revertToBuiltinIfHydrated(live: LiveGrinderTarget, options: { force: boolean; webOnly: boolean }): void {
    const wasHydrated = grinderNeuralHydration.lastHydratedDigest(live.deviceId) !== undefined;
    grinderNeuralHydration.recordExplicitSync(live.deviceId, null);
    if (!wasHydrated || options.force) {
        return;
    }
    replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
    pushNeuralPatch(live, { neuralModelMode: 'builtin' }, options.webOnly);
}

/**
 * Hydrate a live Grinder node with its persisted imported `.nam` neural model
 * from project truth without requiring `GrinderPanel` to mount. Restores the
 * neural library from IndexedDB on demand, handles CRDT revert-to-builtin
 * transitions, and fences stale async completions across device removal,
 * reload, project switch, or subsequent edits.
 */
export async function hydrateGrinderNeuralModelFromProject({
    deviceId,
    logger,
    force,
    webOnly = false,
}: HydrateGrinderNeuralModelInput): Promise<void> {
    const initial = readLiveGrinderTarget(deviceId);
    if (!initial) {
        grinderNeuralHydration.clearHydrated(deviceId);
        return;
    }
    if (!needsGrinderNeuralLibraryRestore(initial.parameterValues)) {
        revertToBuiltinIfHydrated(initial, { force, webOnly });
        return;
    }

    let live = initial;
    let resolved = resolveGrinderImportedNeuralPatch(
        live.parameterValues,
        grinderNeuralLibraryStore.value?.entries ?? []
    );
    if (
        !force &&
        resolved.status === 'resolved' &&
        grinderNeuralHydration.lastHydratedDigest(deviceId) === resolved.modelDigest
    ) {
        return;
    }

    const token = grinderNeuralHydration.begin(deviceId);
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
    applyResolvedHydration(live, resolved, { force, webOnly, logger });
}
