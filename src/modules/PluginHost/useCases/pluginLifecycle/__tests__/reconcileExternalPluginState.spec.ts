import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { base64ToBytes, bytesToBase64 } from '#/utils/base64';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../../stores/externalPluginActivationStore';
import {
    defaultExternalPluginParameterState,
    writeExternalPluginParameterSnapshot,
    externalPluginParameterStore,
} from '../../../stores/externalPluginParameterStore';
import {
    acceptedExternalPluginStates,
    failedExternalPluginRestoreChunks,
    locallyEditedExternalInstances,
} from '../acceptedExternalPluginStates';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { announceExternalPluginParameterEdit } from '../announceExternalPluginParameterEdit';
import { clearExternalPluginRemoteStateNotice } from '../clearExternalPluginRemoteStateNotice';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { externalPluginActivationOutcomes, externalPluginActivationTasks } from '../externalPluginActivationTasks';
import { NO_ENGINE_MESSAGE } from '../externalPluginNoEngineMessage';
import { externalPluginRemoteStateMessages } from '../externalPluginRemoteStateMessages';
import { externalPluginRestoreFailures } from '../externalPluginRestoreFailures';
import { externalPluginServiceMessages } from '../externalPluginServiceMessages';
import { externalPluginStateCaptureAuthority } from '../externalPluginStateCaptureAuthority';
import { loadedExternalInstancePluginNames, loadedExternalInstances } from '../loadedExternalInstances';
import { markExternalPluginEngineAttached } from '../markExternalPluginEngineAttached';
import { markExternalPluginRestoreFailure } from '../markExternalPluginRestoreFailure';
import { reconcileExternalPluginState } from '../reconcileExternalPluginState';
import { recordAcceptedExternalPluginState } from '../recordAcceptedExternalPluginState';
import { restorePluginState } from '../restorePluginState';
import { watchExternalPluginService } from '../watchExternalPluginService';
import { watchPluginStateDirty } from '../watchPluginStateDirty';

const mocks = vi.hoisted(() => ({
    loadPlugin: vi.fn<(pluginId: string, instanceId: string) => Promise<unknown>>(),
    getPluginState: vi.fn<(instanceId: string) => Promise<Uint8Array>>(),
    setPluginState: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    refreshExternalPluginParameters: vi.fn<(instanceId: string) => Promise<readonly []>>(),
    onPluginServiceChanged:
        vi.fn<
            (
                handler: (event: { instance_id: string; out_of_service_reason: string | null }) => void
            ) => Promise<() => void>
        >(),
    onPluginStateDirty: vi.fn<(handler: (dirty: { instance_id: string }) => void) => Promise<() => void>>(),
}));

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: mocks.loadPlugin }));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({ getPluginState: mocks.getPluginState }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: mocks.setPluginState }));
vi.mock('../../../repositories/pluginBridge/onPluginServiceChanged', () => ({
    onPluginServiceChanged: mocks.onPluginServiceChanged,
}));
vi.mock('../../../repositories/pluginBridge/onPluginStateDirty', () => ({
    onPluginStateDirty: mocks.onPluginStateDirty,
}));
vi.mock('../refreshExternalPluginParameters', () => ({
    refreshExternalPluginParameters: mocks.refreshExternalPluginParameters,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const INSTANCE_ID = 'inst-reconcile';
const PLUGIN_ID = 'serum';
const PLUGIN_NAME = 'Serum';

let emitService: ((event: { instance_id: string; out_of_service_reason: string | null }) => void) | undefined;
mocks.onPluginServiceChanged.mockImplementation((handler) => {
    emitService = handler;
    return Promise.resolve(() => {});
});

const bytesOf = (value: string): Uint8Array => new TextEncoder().encode(value);
const S0 = bytesToBase64(bytesOf('s0'));
const S1 = bytesToBase64(bytesOf('s1'));
const S2 = bytesToBase64(bytesOf('s2'));
const LOCAL = bytesToBase64(bytesOf('local-edit'));

function seedActiveInstance(slot: { status: 'active' | 'error' | 'loading'; message?: string } = { status: 'active' }) {
    loadedExternalInstances.add(INSTANCE_ID);
    loadedExternalInstancePluginNames.set(INSTANCE_ID, PLUGIN_NAME);
    externalPluginActivationStore.set({
        ...defaultExternalPluginActivationState,
        byInstanceId: { [INSTANCE_ID]: slot },
    });
}

describe('reconcileExternalPluginState', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLoadedExternalPlugins();
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        mocks.loadPlugin.mockResolvedValue({
            instance_id: INSTANCE_ID,
            plugin_id: PLUGIN_ID,
            name: PLUGIN_NAME,
            parameters: [],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 1,
        });
        mocks.getPluginState.mockResolvedValue(base64ToBytes(S0));
        mocks.setPluginState.mockResolvedValue(undefined);
        mocks.refreshExternalPluginParameters.mockResolvedValue([]);
        mocks.onPluginStateDirty.mockResolvedValue(() => {});
    });

    afterEach(() => {
        clearLoadedExternalPlugins();
    });

    it('applies incoming chunk when live host still matches the accepted baseline', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);

        const result = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });

        expect(result).toBe('applied');
        expect(mocks.setPluginState).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID, base64ToBytes(S1));
        expect(mocks.refreshExternalPluginParameters).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
        expect(acceptedExternalPluginStates.get(INSTANCE_ID)?.stateChunk).toBe(S1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('returns already-current without IPC when accepted baseline already matches', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S1);

        const result = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });

        expect(result).toBe('already-current');
        expect(mocks.getPluginState).not.toHaveBeenCalled();
        expect(mocks.setPluginState).not.toHaveBeenCalled();
    });

    it('records accepted baseline without setPluginState when live bytes already match incoming chunk', async () => {
        seedActiveInstance();
        mocks.getPluginState.mockResolvedValueOnce(base64ToBytes(S1));

        const result = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });

        expect(result).toBe('already-current');
        expect(mocks.setPluginState).not.toHaveBeenCalled();
        expect(acceptedExternalPluginStates.get(INSTANCE_ID)?.stateChunk).toBe(S1);
    });

    it('keeps local edits on conflict, warns once per chunk and generation, and clears on save', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        mocks.getPluginState.mockResolvedValue(base64ToBytes(LOCAL));

        const first = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(first).toBe('conflict');
        expect(mocks.setPluginState).not.toHaveBeenCalled();
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
            status: 'active',
            message: 'Collaborator update not applied — local edits in this plugin differ.',
        });
        expect(notifyUser).toHaveBeenCalledTimes(1);

        // Same chunk again uses the fast path: no repeated IPC or toast.
        mocks.getPluginState.mockClear();
        const second = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(second).toBe('conflict');
        expect(mocks.getPluginState).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledTimes(1);

        // Recording the saved local edit clears the notice.
        recordAcceptedExternalPluginState(INSTANCE_ID, LOCAL);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
        expect(externalPluginRemoteStateMessages.has(INSTANCE_ID)).toBe(false);
    });

    it('handles rejected remote chunk as restore failure, skips retry of same chunk, and recovers on next valid chunk', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        mocks.setPluginState.mockRejectedValueOnce(new Error('bad chunk'));

        const failed = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(failed).toBe('restore-failed');
        expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(true);
        expect(failedExternalPluginRestoreChunks.get(INSTANCE_ID)?.stateChunk).toBe(S1);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
            status: 'error',
            message: 'bad chunk',
        });
        expect(notifyUser).toHaveBeenCalledTimes(1);

        // Same rejected chunk is skipped without extra IPC.
        mocks.setPluginState.mockClear();
        const skipped = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(skipped).toBe('restore-failed');
        expect(mocks.setPluginState).not.toHaveBeenCalled();

        // Valid newer chunk recovers the instance and restores active slot.
        const recovered = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S2,
        });
        expect(recovered).toBe('applied');
        expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
        expect(acceptedExternalPluginStates.get(INSTANCE_ID)?.stateChunk).toBe(S2);
    });

    it('retries unreadable live state without duplicating warnings and recovers once the read succeeds', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        mocks.getPluginState.mockRejectedValueOnce(new Error('read failed'));

        const first = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(first).toBe('not-applied');
        expect(mocks.setPluginState).not.toHaveBeenCalled();
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
            status: 'active',
            message: 'Collaborator update not applied — plugin state could not be read.',
        });
        expect(notifyUser).toHaveBeenCalledTimes(1);

        // Second attempt retries getPluginState; failing again suppresses duplicate warning.
        mocks.getPluginState.mockClear();
        mocks.getPluginState.mockRejectedValueOnce(new Error('still failing'));
        const second = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(second).toBe('not-applied');
        expect(mocks.getPluginState).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledTimes(1);

        // Third attempt succeeds and applies S1 cleanly.
        mocks.getPluginState.mockResolvedValueOnce(base64ToBytes(S0));
        const recovered = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(recovered).toBe('applied');
        expect(mocks.setPluginState).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID, base64ToBytes(S1));
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
        expect(acceptedExternalPluginStates.get(INSTANCE_ID)?.stateChunk).toBe(S1);
    });

    it('synchronizes activation outcome on remote restore failure so activateExternalPlugin retries and recovers', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        mocks.setPluginState.mockRejectedValueOnce(new Error('bad remote chunk'));

        const failed = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(failed).toBe('restore-failed');
        expect(externalPluginActivationOutcomes.get(INSTANCE_ID)).toEqual({
            status: 'failed',
            stage: 'restore',
            reason: 'bad remote chunk',
        });

        mocks.setPluginState.mockResolvedValueOnce(undefined);
        const retried = await activateExternalPlugin({
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            instanceId: INSTANCE_ID,
            stateChunk: S1,
        });
        expect(retried).toEqual({ status: 'active' });
        expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
        expect(acceptedExternalPluginStates.get(INSTANCE_ID)?.stateChunk).toBe(S1);
    });

    it('marks activation outcome active on remote recovery so subsequent Play does not overwrite later local edits', async () => {
        mocks.setPluginState.mockRejectedValueOnce(new Error('initial restore rejected'));
        const initial = await activateExternalPlugin({
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            instanceId: INSTANCE_ID,
            stateChunk: S0,
        });
        expect(initial).toEqual({ status: 'failed', stage: 'restore', reason: 'initial restore rejected' });
        mocks.setPluginState.mockClear();

        mocks.setPluginState.mockResolvedValueOnce(undefined);
        const recovered = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(recovered).toBe('applied');
        expect(externalPluginActivationOutcomes.get(INSTANCE_ID)).toEqual({ status: 'active' });
        expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
        mocks.setPluginState.mockClear();

        // Subsequent Play / strip ensure must not re-issue retryLoadedRestore.
        const replay = await activateExternalPlugin({
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            instanceId: INSTANCE_ID,
            stateChunk: S1,
        });
        expect(replay).toEqual({ status: 'active' });
        expect(mocks.setPluginState).not.toHaveBeenCalled();
    });

    it('returns superseded without mutating failure, slot, or baseline when an activation starts or token invalidates during setPluginState', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        const pendingSet = Promise.withResolvers<void>();
        mocks.setPluginState.mockReturnValueOnce(pendingSet.promise);

        const reconcile = reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());

        // Token invalidates mid-apply while setPluginState is in flight.
        externalPluginStateCaptureAuthority.invalidate(INSTANCE_ID);
        pendingSet.resolve();

        await expect(reconcile).resolves.toBe('superseded');
        expect(acceptedExternalPluginStates.get(INSTANCE_ID)?.stateChunk).toBe(S0);
        expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);

        // Activation task starts mid-apply and setPluginState rejects.
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        mocks.getPluginState.mockResolvedValueOnce(base64ToBytes(S0));
        const pendingReject = Promise.withResolvers<void>();
        mocks.setPluginState.mockReturnValueOnce(pendingReject.promise);
        const reconcileFail = reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledTimes(2));

        externalPluginActivationTasks.set(INSTANCE_ID, Promise.resolve({ status: 'active' }));
        pendingReject.reject(new Error('late error'));

        await expect(reconcileFail).resolves.toBe('superseded');
        expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
    });

    it('clears a standing remote-state notice without IPC when stateChunk is empty', async () => {
        seedActiveInstance();
        const message = 'Collaborator update not applied — local edits in this plugin differ.';
        externalPluginRemoteStateMessages.set(INSTANCE_ID, {
            stateChunk: S1,
            authorityToken: externalPluginStateCaptureAuthority.current(INSTANCE_ID),
            message,
            outcome: 'conflict',
        });
        externalPluginActivationStore.set({
            ...defaultExternalPluginActivationState,
            byInstanceId: { [INSTANCE_ID]: { status: 'active', message } },
        });

        const result = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: '',
        });
        expect(result).toBe('already-current');
        expect(mocks.getPluginState).not.toHaveBeenCalled();
        expect(mocks.setPluginState).not.toHaveBeenCalled();
        expect(externalPluginRemoteStateMessages.has(INSTANCE_ID)).toBe(false);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
    });

    it('clears a standing remote-state notice on direct restorePluginState', async () => {
        seedActiveInstance();
        const message = 'Collaborator update not applied — local edits in this plugin differ.';
        externalPluginRemoteStateMessages.set(INSTANCE_ID, {
            stateChunk: S1,
            authorityToken: externalPluginStateCaptureAuthority.current(INSTANCE_ID),
            message,
            outcome: 'conflict',
        });
        externalPluginActivationStore.set({
            ...defaultExternalPluginActivationState,
            byInstanceId: { [INSTANCE_ID]: { status: 'active', message } },
        });

        await restorePluginState(INSTANCE_ID, S2);

        expect(externalPluginRemoteStateMessages.has(INSTANCE_ID)).toBe(false);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
    });

    it('waits for in-flight activation and returns superseded when chunk changed during the wait', async () => {
        seedActiveInstance();
        const activation = Promise.withResolvers<{ status: 'active' }>();
        externalPluginActivationTasks.set(INSTANCE_ID, activation.promise);
        let current = true;

        const reconcile = reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
            isCurrentStateChunk: () => current,
        });

        current = false;
        externalPluginActivationTasks.delete(INSTANCE_ID);
        activation.resolve({ status: 'active' });

        await expect(reconcile).resolves.toBe('superseded');
        expect(mocks.getPluginState).not.toHaveBeenCalled();
        expect(mocks.setPluginState).not.toHaveBeenCalled();
    });

    it('returns superseded when chunk ceases to be current during live-state read', async () => {
        seedActiveInstance();
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        const read = Promise.withResolvers<Uint8Array>();
        mocks.getPluginState.mockReturnValueOnce(read.promise);
        let current = true;

        const reconcile = reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
            isCurrentStateChunk: () => current,
        });

        await vi.waitFor(() => expect(mocks.getPluginState).toHaveBeenCalledOnce());
        current = false;
        read.resolve(base64ToBytes(LOCAL));

        await expect(reconcile).resolves.toBe('superseded');
        expect(externalPluginRemoteStateMessages.has(INSTANCE_ID)).toBe(false);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('respects NO_ENGINE_MESSAGE and out-of-service message precedence around remote notices', async () => {
        watchExternalPluginService();
        await Promise.resolve();

        seedActiveInstance({ status: 'active', message: NO_ENGINE_MESSAGE });
        writeExternalPluginParameterSnapshot(INSTANCE_ID, { engineAttached: false, parameters: [] });
        recordAcceptedExternalPluginState(INSTANCE_ID, S0);
        mocks.getPluginState.mockResolvedValueOnce(base64ToBytes(LOCAL));

        const conflict = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(conflict).toBe('conflict');
        // NO_ENGINE_MESSAGE stays visible while engine is not attached.
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
            status: 'active',
            message: NO_ENGINE_MESSAGE,
        });

        // Once engine attaches, the remembered remote notice becomes visible.
        markExternalPluginEngineAttached({ instanceId: INSTANCE_ID });
        const remoteMessage = externalPluginRemoteStateMessages.get(INSTANCE_ID)?.message;
        expect(remoteMessage).toBeDefined();
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
            status: 'active',
            message: remoteMessage,
        });

        // Out-of-service message overrides the remote notice.
        emitService?.({ instance_id: INSTANCE_ID, out_of_service_reason: 'processing failed' });
        const serviceMessage = externalPluginServiceMessages.get(INSTANCE_ID);
        expect(serviceMessage).toBeDefined();
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]?.message).toBe(serviceMessage);

        // Returning to service restores the remote notice.
        emitService?.({ instance_id: INSTANCE_ID, out_of_service_reason: null });
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
            status: 'active',
            message: remoteMessage,
        });
    });

    it('treats an instance without baseline as untouched until dirty or parameter edit is reported', async () => {
        let emitDirty: ((dirty: { instance_id: string }) => void) | undefined;
        mocks.onPluginStateDirty.mockImplementationOnce((handler) => {
            emitDirty = handler;
            return Promise.resolve(() => {});
        });
        await watchPluginStateDirty(() => {});

        seedActiveInstance();
        mocks.getPluginState.mockResolvedValue(base64ToBytes(LOCAL));

        // Untouched (no baseline, no local edit signal): applies S1.
        const applied = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S1,
        });
        expect(applied).toBe('applied');

        // Clear baseline to test local-edit signals independently.
        acceptedExternalPluginStates.delete(INSTANCE_ID);
        emitDirty?.({ instance_id: INSTANCE_ID });
        expect(locallyEditedExternalInstances.has(INSTANCE_ID)).toBe(true);
        const dirtyConflict = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S2,
        });
        expect(dirtyConflict).toBe('conflict');

        // Also test parameter edit signal.
        locallyEditedExternalInstances.delete(INSTANCE_ID);
        externalPluginRemoteStateMessages.delete(INSTANCE_ID);
        announceExternalPluginParameterEdit({
            instanceId: INSTANCE_ID,
            parameterId: 1,
            kind: 'value',
            value: 0.5,
        });
        expect(locallyEditedExternalInstances.has(INSTANCE_ID)).toBe(true);
        const paramConflict = await reconcileExternalPluginState({
            instanceId: INSTANCE_ID,
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            stateChunk: S2,
        });
        expect(paramConflict).toBe('conflict');
    });

    it('clears only the remembered remote notice and leaves higher-priority messages alone', () => {
        seedActiveInstance({ status: 'active', message: 'out of service' });
        externalPluginServiceMessages.set(INSTANCE_ID, 'out of service');
        externalPluginRemoteStateMessages.set(INSTANCE_ID, {
            stateChunk: S1,
            authorityToken: externalPluginStateCaptureAuthority.current(INSTANCE_ID),
            message: 'Collaborator update not applied — local edits in this plugin differ.',
            outcome: 'conflict',
        });

        clearExternalPluginRemoteStateNotice(INSTANCE_ID);

        expect(externalPluginRemoteStateMessages.has(INSTANCE_ID)).toBe(false);
        expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
            status: 'active',
            message: 'out of service',
        });
    });

    it('records failedExternalPluginRestoreChunks when markExternalPluginRestoreFailure receives a chunk', () => {
        seedActiveInstance();
        markExternalPluginRestoreFailure(INSTANCE_ID, S1);

        expect(failedExternalPluginRestoreChunks.get(INSTANCE_ID)?.stateChunk).toBe(S1);
    });
});
