import { type Logger } from '#/infra/logger/types';
import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { getEligibleDeviceParameterValues, getTrackStoreState } from '#/modules/Arrangement/useCases';
import { updateDevicePatch } from '#/modules/AudioEngine/useCases';
import {
    GRINDER_NEURAL_DIGEST_PARAM_KEYS,
    GRINDER_NEURAL_MODEL_MODE_KEY,
    GRINDER_NEURAL_MODEL_SLOT_KEY,
} from '#/utils/grinderNeuralParameterLaw';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import {
    needsGrinderNeuralLibraryRestore,
    resolveGrinderImportedNeuralPatch,
    type GrinderImportedNeuralPatchResolution,
} from '../models/GrinderNeuralModelContent';
import { grinderNeuralProfileFromParamValues } from '../models/GrinderNeuralProfileParams';
import { DEFAULT_PATCH } from '../models/GrinderPatch';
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

function isLiveGrinderDevice(trackId: string, deviceId: string): boolean {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const track = tracks.find((candidate) => candidate.id === trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    return device?.type === DEVICE_TYPE_IDS.grinder;
}

function readLiveGrinderTarget(deviceId: string): LiveGrinderTarget | null {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return null;
    }
    if (!isLiveGrinderDevice(target.trackId, target.deviceId)) {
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

function readBuiltinSlot(parameterValues: Readonly<Record<string, unknown>>): number | null {
    const raw = parameterValues[GRINDER_NEURAL_MODEL_SLOT_KEY];
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : null;
}

function resolveDefaultBuiltinSlot(): number {
    return getNeuralModelSlot(DEFAULT_PATCH.neuralModelId) ?? 0;
}

function syncBuiltinSlotSelectionIfNeeded(live: LiveGrinderTarget): void {
    const slot = readBuiltinSlot(live.parameterValues);
    if (slot === null) {
        if (
            grinderNeuralHydration.hasObservedBuiltinSlot(live.deviceId) &&
            grinderNeuralHydration.lastBuiltinSlot(live.deviceId) !== null
        ) {
            grinderNeuralHydration.recordBuiltinSlot(live.deviceId, null);
            replaceGrinderProjectParameters(live.deviceId, {
                ...live.parameterValues,
                [GRINDER_NEURAL_MODEL_MODE_KEY]: 0,
            });
            pushNeuralPatch(
                live,
                { neuralModelMode: 'builtin', neuralModelSlot: resolveDefaultBuiltinSlot() },
                false
            );
        }
        return;
    }
    if (!grinderNeuralHydration.hasObservedBuiltinSlot(live.deviceId)) {
        grinderNeuralHydration.observeBuiltinSlot(live.deviceId, slot);
        return;
    }
    if (grinderNeuralHydration.lastBuiltinSlot(live.deviceId) === slot) {
        return;
    }
    grinderNeuralHydration.recordBuiltinSlot(live.deviceId, slot);
    replaceGrinderProjectParameters(live.deviceId, { ...live.parameterValues, [GRINDER_NEURAL_MODEL_MODE_KEY]: 0 });
    pushNeuralPatch(live, { neuralModelMode: 'builtin', neuralModelSlot: slot }, false);
}

function revertToBuiltinIfHydrated(live: LiveGrinderTarget, options: { force: boolean; webOnly: boolean }): void {
    if (options.force) {
        if (options.webOnly) {
            grinderNeuralHydration.begin(live.deviceId, 'web');
            grinderNeuralHydration.consumeWebLoadedModel(live.deviceId);
        }
        return;
    }
    if (!grinderNeuralHydration.needsBuiltinRevert(live.deviceId)) {
        if (!options.webOnly) {
            syncBuiltinSlotSelectionIfNeeded(live);
        }
        return;
    }
    const builtinParameters = { ...live.parameterValues, [GRINDER_NEURAL_MODEL_MODE_KEY]: 0 };
    if (options.webOnly) {
        grinderNeuralHydration.consumeWebLoadedModel(live.deviceId);
    } else {
        grinderNeuralHydration.recordExplicitSync(live.deviceId, null);
    }
    replaceGrinderProjectParameters(live.deviceId, builtinParameters);
    const slot = getNeuralModelSlot(getGrinderState(live.deviceId).patch.neuralModelId);
    if (!options.webOnly) {
        grinderNeuralHydration.recordBuiltinSlot(live.deviceId, slot);
    }
    const builtinPatch = { neuralModelMode: 'builtin', neuralModelSlot: slot ?? resolveDefaultBuiltinSlot() };
    pushNeuralPatch(live, builtinPatch, options.webOnly);
}

function handleNoneHydration(live: LiveGrinderTarget, webOnly: boolean): void {
    if (!needsGrinderNeuralLibraryRestore(live.parameterValues)) {
        grinderNeuralHydration.clearHydrated(live.deviceId);
        return;
    }
    if (webOnly) {
        const hadWebModel = grinderNeuralHydration.consumeWebLoadedModel(live.deviceId);
        if (!hadWebModel) {
            return;
        }
        const recordProfile = grinderNeuralProfileFromParamValues(live.parameterValues);
        if (!recordProfile) {
            return;
        }
        replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
        pushNeuralPatch(live, { neuralModelMode: 'imported', profile: recordProfile }, true);
        return;
    }
    const { hadDualModel, hadWebModel } = grinderNeuralHydration.clearDualLoadedModelOnLegacyNone(live.deviceId);
    if (!hadDualModel && !hadWebModel) {
        return;
    }
    const recordProfile = grinderNeuralProfileFromParamValues(live.parameterValues);
    if (!recordProfile) {
        return;
    }
    grinderNeuralHydration.beginExplicitSync(live.deviceId);
    replaceGrinderProjectParameters(live.deviceId, live.parameterValues);
    pushNeuralPatch(live, { neuralModelMode: 'imported', profile: recordProfile }, false);
}

function applyResolvedHydration(
    live: LiveGrinderTarget,
    resolved: GrinderImportedNeuralPatchResolution,
    options: { force: boolean; webOnly: boolean; logger: Pick<Logger, 'warn'> }
): void {
    if (resolved.status === 'none') {
        handleNoneHydration(live, options.webOnly);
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
        grinderNeuralHydration.markWebHydrated(live.deviceId, resolved.modelDigest);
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
        if (grinderNeuralHydration.isCurrent(deviceId, token)) {
            options.logger.warn(`Failed to restore Grinder neural library for ${deviceId}: ${String(error)}`);
        }
        return null;
    }
    if (!grinderNeuralHydration.isCurrent(deviceId, token)) {
        return null;
    }
    const current = readLiveGrinderTarget(deviceId);
    if (!current) {
        grinderNeuralHydration.invalidateDevice(deviceId);
        return null;
    }
    if (!needsGrinderNeuralLibraryRestore(current.parameterValues)) {
        revertToBuiltinIfHydrated(current, { force: false, webOnly: options.webOnly });
        return null;
    }
    const resolved = resolveGrinderImportedNeuralPatch(current.parameterValues, readLibraryEntries());
    return { live: current, resolved };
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
        grinderNeuralHydration.invalidateDevice(deviceId);
        return;
    }
    if (!needsGrinderNeuralLibraryRestore(initial.parameterValues)) {
        revertToBuiltinIfHydrated(initial, { force, webOnly });
        return;
    }

    grinderNeuralHydration.markImportedPending(deviceId);
    const resolved = resolveGrinderImportedNeuralPatch(initial.parameterValues, readLibraryEntries());
    if (
        !force &&
        resolved.status === 'resolved' &&
        grinderNeuralHydration.lastHydratedDigest(deviceId) === resolved.modelDigest
    ) {
        return;
    }

    const channel = webOnly ? 'web' : 'dual';
    if (!shouldAwaitLibraryRestore(resolved)) {
        grinderNeuralHydration.begin(deviceId, channel);
        applyResolvedHydration(initial, resolved, { force, webOnly, logger });
        return;
    }

    const token = grinderNeuralHydration.begin(deviceId, channel);
    const refreshed = await restoreLibraryAndReReadTarget(deviceId, token, { webOnly, logger });
    if (!refreshed) {
        return;
    }
    applyResolvedHydration(refreshed.live, refreshed.resolved, { force, webOnly, logger });
}
