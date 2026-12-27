import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';

import {
    GRINDER_NAM_UNAVAILABLE_REASON,
    needsGrinderNeuralLibraryRestore,
    resolveGrinderImportedNeuralPatch,
} from '../models/GrinderNeuralModelContent';
import { grinderNeuralLibraryStore } from '../stores/grinderNeuralLibraryStore';

import { captureOfflineGrinder } from './captureOfflineGrinder';
import { restoreGrinderNeuralLibrary } from './restoreGrinderNeuralLibrary';

type PrepareOfflineGrinderInput = {
    deviceId: string;
    captured?: ReturnType<typeof captureOfflineGrinder>;
    applyPatch?: (patch: Record<string, unknown>) => void;
    signal?: AbortSignal;
};

function formatUnavailableError(reason: string): Error {
    const state = grinderNeuralLibraryStore.value;
    const libraryError = state?.restoreError ?? state?.error;
    if (libraryError) {
        return new Error(`${reason}: ${libraryError}`);
    }
    return new Error(reason);
}

function readLibraryEntries() {
    return grinderNeuralLibraryStore.value?.entries ?? [];
}

async function resolveWithColdRestore(parameterValues: Readonly<Record<string, unknown>>, signal?: AbortSignal) {
    const initial = resolveGrinderImportedNeuralPatch(parameterValues, readLibraryEntries());
    const needsRestore =
        (initial.status === 'unavailable' || initial.status === 'none') && !grinderNeuralLibraryStore.value?.hydrated;
    if (!needsRestore) {
        return initial;
    }
    await raceAbortSignal(restoreGrinderNeuralLibrary(), signal);
    signal?.throwIfAborted();
    return resolveGrinderImportedNeuralPatch(parameterValues, readLibraryEntries());
}

/**
 * Hydrate an offline Grinder worklet with its imported `.nam` neural model
 * before `completeOfflineSetup` runs. Fails fast rather than silently rendering
 * the derived-profile scalar substitute when a referenced `.nam` model cannot
 * be resolved.
 */
export async function prepareOfflineGrinder({
    deviceId,
    captured,
    applyPatch,
    signal,
}: PrepareOfflineGrinderInput): Promise<void> {
    const state = captured === undefined ? captureOfflineGrinder({ deviceId }) : captured;
    if (!state || !needsGrinderNeuralLibraryRestore(state.parameterValues)) {
        return;
    }

    const resolved = await resolveWithColdRestore(state.parameterValues, signal);
    if (resolved.status === 'none') {
        const restoreError = grinderNeuralLibraryStore.value?.restoreError;
        if (restoreError) {
            throw new Error(`${GRINDER_NAM_UNAVAILABLE_REASON}: ${restoreError}`);
        }
        return;
    }
    if (resolved.status === 'unavailable') {
        throw formatUnavailableError(resolved.reason);
    }
    if (resolved.status === 'ambiguous') {
        throw new Error(resolved.reason);
    }
    if (!applyPatch) {
        throw new Error('Offline Grinder neural model hydration requires a patch target');
    }
    applyPatch(resolved.patch);
}
