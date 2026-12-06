import { type Logger } from '#/infra/logger/types';
import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { getEligibleDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { updateDeviceParam, updateDevicePatch, updateWebDeviceParam } from '#/modules/AudioEngine/useCases';
import { GRINDER_NEURAL_DIGEST_PARAM_KEYS, GRINDER_NEURAL_MODEL_MODE_KEY } from '#/utils/grinderNeuralParameterLaw';

import {
    needsGrinderNeuralLibraryRestore,
    resolveGrinderImportedNeuralPatch,
    type GrinderImportedNeuralPatchResolution,
} from '../models/GrinderNeuralModelContent';
import { grinderNeuralLibraryStore } from '../stores/grinderNeuralLibraryStore';
import { getGrinderState, replaceGrinderProjectParameters } from '../stores/grinderStore';

import { grinderNeuralHydration, type GrinderHydrationToken } from './grinderNeuralHydrationState';
import { getNeuralModelSlot } from './grinderParamBridge/getNeuralModelSlot';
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

function pushBuiltinSlot(live: LiveGrinderTarget, slot: number, webOnly: boolean): void {
    if (webOnly) {
        updateWebDeviceParam({
            trackId: live.trackId,
            deviceId: live.deviceId,
            paramId: 'neuralModelSlot',
            value: slot,
        });
        return;
    }
    updateDeviceParam(live.trackId, live.deviceId, 'neuralModelSlot', slot);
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

function readLibraryEntries() {
    return grinderNeuralLibraryStore.value?.entries ?? [];
}

function shouldAwaitLibraryRestore(resolved: GrinderImportedNeuralPatchResolution): boolean {
    if (grinderNeuralLibraryStore.value?.hydrated) {
        return false;
    }
    return resolved.status === 'unavailable' || resolved.status === 'none';
}

function readDigestSignature(parameterValues: Readonly<Record<string, number>>): string {
    return GRINDER_NEURAL_DIGEST_PARAM_KEYS.map((key) => {
        const value = parameterValues[key];
        return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
    }).join(',');
}

function buildHydrationIssueDetail(reason: string): string {
    const libraryError = grinderNeuralLibraryStore.value?.error;
    return libraryError ? `${reason}: ${libraryError}` : reason;
}

function buildHydrationIssueKey(parameterValues: Readonly<Record<string, number>>, detail: string): string {
    return `${readDigestSignature(parameterValues)}::${detail}`;
}

function reportHydrationIssue(
    live: LiveGrinderTarget,
    reason: string,
    force: boolean,
    logger: Pick<Logger, 'warn'>
): void {
    const detail = buildHydrationIssueDetail(reason);
    const issueKey = buildHydrationIssueKey(live.parameterValues, detail);
    if (!force && grinderNeuralHydration.lastIssueKey(live.deviceId) === issueKey) {
        return;
    }
    grinderNeuralHydration.markIssue(live.deviceId, issueKey);
    replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
    logger.warn(`Could not hydrate imported Grinder NAM model for ${live.deviceId}: ${detail}`);
}

function revertToBuiltinIfHydrated(live: LiveGrinderTarget, options: { force: boolean; webOnly: boolean }): void {
    if (options.force) {
        return;
    }
    if (!grinderNeuralHydration.needsBuiltinRevert(live.deviceId)) {
        return;
    }
    const builtinParameters = { ...live.parameterValues, [GRINDER_NEURAL_MODEL_MODE_KEY]: 0 };
    if (!options.webOnly) {
        grinderNeuralHydration.recordExplicitSync(live.deviceId, null);
    }
    replaceGrinderProjectParameters(live.deviceId, builtinParameters);
    pushNeuralPatch(live, { neuralModelMode: 'builtin' }, options.webOnly);
    const slot = getNeuralModelSlot(getGrinderState(live.deviceId).patch.neuralModelId);
    if (slot !== null) {
        pushBuiltinSlot(live, slot, options.webOnly);
    }
}

function applyResolvedHydration(
    live: LiveGrinderTarget,
    resolved: GrinderImportedNeuralPatchResolution,
    options: { force: boolean; webOnly: boolean; logger: Pick<Logger, 'warn'> }
): void {
    if (resolved.status === 'none') {
        if (needsGrinderNeuralLibraryRestore(live.parameterValues)) {
            grinderNeuralHydration.clearHydratedDigestOnly(live.deviceId);
        } else {
            grinderNeuralHydration.clearHydrated(live.deviceId);
        }
        return;
    }
    if (resolved.status === 'unavailable' || resolved.status === 'ambiguous') {
        reportHydrationIssue(live, resolved.reason, options.force, options.logger);
        return;
    }
    if (!options.force && grinderNeuralHydration.lastHydratedDigest(live.deviceId) === resolved.modelDigest) {
        return;
    }
    if (options.webOnly) {
        grinderNeuralHydration.markWebHydrated(live.deviceId);
    } else {
        grinderNeuralHydration.markHydrated(live.deviceId, resolved.modelDigest);
    }
    replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
    pushNeuralPatch(live, resolved.patch, options.webOnly);
}

async function restoreLibraryAndReReadTarget(
    deviceId: string,
    token: GrinderHydrationToken,
    options: { webOnly: boolean; logger: Pick<Logger, 'warn'> }
): Promise<{ live: LiveGrinderTarget; resolved: GrinderImportedNeuralPatchResolution } | null> {
    try {
        await restoreGrinderNeuralLibrary();
    } catch (error) {
        options.logger.warn(`Failed to restore Grinder neural library for ${deviceId}: ${String(error)}`);
        return null;
    }
    if (!grinderNeuralHydration.isCurrent(deviceId, token)) {
        return null;
    }
    const current = readLiveGrinderTarget(deviceId);
    if (!current) {
        grinderNeuralHydration.clearHydrated(deviceId);
        return null;
    }
    if (!needsGrinderNeuralLibraryRestore(current.parameterValues)) {
        revertToBuiltinIfHydrated(current, { force: false, webOnly: options.webOnly });
        return null;
    }
    const resolved = resolveGrinderImportedNeuralPatch(current.parameterValues, readLibraryEntries());
    return { live: current, resolved };
}

function canSkipHydrationBeforeBegin(
    live: LiveGrinderTarget,
    resolved: GrinderImportedNeuralPatchResolution,
    force: boolean
): boolean {
    if (
        !force &&
        resolved.status === 'resolved' &&
        grinderNeuralHydration.lastHydratedDigest(live.deviceId) === resolved.modelDigest
    ) {
        return true;
    }
    if (shouldAwaitLibraryRestore(resolved)) {
        return false;
    }
    if (resolved.status === 'none') {
        grinderNeuralHydration.clearHydratedDigestOnly(live.deviceId);
        return true;
    }
    if (!force && (resolved.status === 'unavailable' || resolved.status === 'ambiguous')) {
        const detail = buildHydrationIssueDetail(resolved.reason);
        return (
            grinderNeuralHydration.lastIssueKey(live.deviceId) === buildHydrationIssueKey(live.parameterValues, detail)
        );
    }
    return false;
}

/**
 * Hydrate a live Grinder node with its persisted imported `.nam` neural model
 * from project truth without requiring `GrinderPanel` to mount. Restores the
 * neural library from IndexedDB on demand, handles CRDT revert-to-builtin
 * transitions (including built-in slot re-selection), isolates Web-only vs
 * dual CRDT fences, and fences stale async completions across device removal,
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

    grinderNeuralHydration.markImportedPending(deviceId);
    let live = initial;
    let resolved = resolveGrinderImportedNeuralPatch(live.parameterValues, readLibraryEntries());
    if (canSkipHydrationBeforeBegin(live, resolved, force)) {
        return;
    }

    const token = grinderNeuralHydration.begin(deviceId, webOnly ? 'web' : 'dual');
    if (shouldAwaitLibraryRestore(resolved)) {
        const refreshed = await restoreLibraryAndReReadTarget(deviceId, token, { webOnly, logger });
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
