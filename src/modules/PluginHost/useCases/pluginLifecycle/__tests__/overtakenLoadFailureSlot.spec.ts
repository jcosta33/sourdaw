import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { type PluginInstance } from '../../../repositories/pluginBridge/types';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
    type ExternalPluginActivationStatus,
} from '../../../stores/externalPluginActivationStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { forgetRetiredPluginInstances } from '../forgetRetiredPluginInstances';
import { loadedExternalInstances } from '../loadedExternalInstances';
import { projectSwitchLostPlugins } from '../projectSwitchLostPlugins';
import { resetExternalPluginRuntimeForGraphRebuild } from '../resetExternalPluginRuntimeForGraphRebuild';
import { LIFECYCLE_SETTLEMENT_DEADLINE_MS } from '../serializePluginLifecycle';
import { unloadPluginCarryingLiveState } from '../unloadPluginCarryingLiveState';

import type { unloadPlugin as unloadPluginRepoSignature } from '../../../repositories/pluginBridge/unloadPlugin';

// The native host is doubled at the IPC repository boundary, as in carryLiveStateAcrossTeardown.spec.ts;
// every PluginHost use case between a teardown and the next activation is real. These rows pin who may
// write the slot of a load a rebuild overtook, and what settling it leaves alone.
const mocks = vi.hoisted(() => ({
    loadPlugin: vi.fn<(pluginId: string, instanceId: string) => Promise<PluginInstance>>(),
    getPluginState: vi.fn<(instanceId: string) => Promise<Uint8Array>>(),
    setPluginState: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    unloadPlugin: vi.fn<typeof unloadPluginRepoSignature>(),
}));

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: mocks.loadPlugin }));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({ getPluginState: mocks.getPluginState }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: mocks.setPluginState }));
vi.mock('../../../repositories/pluginBridge/unloadPlugin', () => ({ unloadPlugin: mocks.unloadPlugin }));
vi.mock('../../../repositories/pluginBridge/onPluginLatencyChanged', () => ({
    onPluginLatencyChanged: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: vi.fn() } }));

const INSTANCE_ID = 'inst-1';
const DUPLICATE_INSTANCE_ID = 'inst-2';
const CARRIED_INSTANCE_ID = 'inst-3';
const PLUGIN_ID = 'synth';
// base64 'c2F2ZWQ=' is "saved".
const SAVED_CHUNK = 'c2F2ZWQ=';
const SAVED_BYTES = new Uint8Array([115, 97, 118, 101, 100]);
const LIVE_BYTES = new Uint8Array([108, 105, 118, 101]);

type UnloadAnswer = Awaited<ReturnType<typeof unloadPluginRepoSignature>>;

function pluginInstance(instanceId: string): PluginInstance {
    return {
        instance_id: instanceId,
        plugin_id: PLUGIN_ID,
        name: PLUGIN_ID,
        parameters: [],
        is_active: true,
        latency_samples: 0,
        latency_ms: 0,
        tail_samples: 0,
        tail_sequence: 0,
        engine_plugin_id: 1000,
    };
}

function activate(stateChunk: string | undefined, instanceId = INSTANCE_ID) {
    return activateExternalPlugin({ pluginId: PLUGIN_ID, instanceId, stateChunk });
}

function slotOf(instanceId: string): ExternalPluginActivationStatus | undefined {
    return externalPluginActivationStore.value?.byInstanceId[instanceId];
}

function unloadAnswer(instanceId: string | undefined): UnloadAnswer {
    return {
        unloadedInstanceIds: instanceId === undefined ? [...loadedExternalInstances] : [instanceId],
        errors: [],
        reports: [],
    };
}

/** The statuses one instance's slot shows, in order, from now on. */
function recordSlotStatuses(instanceId: string): string[] {
    const statuses: string[] = [];
    const unsubscribe = externalPluginActivationStore.subscribe((state) => {
        const status = state?.byInstanceId[instanceId]?.status;
        if (status !== undefined && statuses.at(-1) !== status) {
            statuses.push(status);
        }
    });
    onTestCleanup(unsubscribe);
    return statuses;
}

const cleanups: (() => void)[] = [];

function onTestCleanup(cleanup: () => void): void {
    cleanups.push(cleanup);
}

describe('the slot of a load a rebuild overtook, which then fails', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLoadedExternalPlugins();
        carriedExternalPluginStates.clear();
        projectSwitchLostPlugins.clear();
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        mocks.loadPlugin.mockImplementation((_pluginId, instanceId) => Promise.resolve(pluginInstance(instanceId)));
        mocks.getPluginState.mockResolvedValue(LIVE_BYTES);
        mocks.setPluginState.mockResolvedValue(undefined);
        mocks.unloadPlugin.mockImplementation((instanceId) => Promise.resolve(unloadAnswer(instanceId)));
    });

    afterEach(() => {
        vi.useRealTimers();
        for (const cleanup of cleanups.splice(0)) {
            cleanup();
        }
    });

    // The fence lets go of the pending load at the deadline and clears the generation; a newer activation
    // of the id then owns the slot, so the old load's refusal must not write its error over it.
    it('leaves the slot to a newer activation of the id when the fence let the old load go first', async () => {
        const oldLoad = Promise.withResolvers<PluginInstance>();
        const newLoad = Promise.withResolvers<PluginInstance>();
        mocks.loadPlugin.mockReturnValueOnce(oldLoad.promise).mockReturnValueOnce(newLoad.promise);
        // Answer both loads however the case ends, so a wedged lifecycle turn cannot leak into later cases.
        onTestFinished(() => {
            oldLoad.resolve(pluginInstance(INSTANCE_ID));
            newLoad.resolve(pluginInstance(INSTANCE_ID));
        });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        const oldActivation = activate(undefined);
        const rebuild = resetExternalPluginRuntimeForGraphRebuild();
        await vi.advanceTimersByTimeAsync(LIFECYCLE_SETTLEMENT_DEADLINE_MS);
        vi.useRealTimers();
        await rebuild;
        expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);

        const newActivation = activate(undefined);
        await vi.waitFor(() => expect(mocks.loadPlugin).toHaveBeenCalledTimes(2));
        expect(slotOf(INSTANCE_ID)).toEqual({ status: 'loading' });

        // The fence's own deadline failure is already on the slot's history; only writes from here count.
        const statuses = recordSlotStatuses(INSTANCE_ID);
        oldLoad.reject(new Error('old load refused'));
        await expect(oldActivation).resolves.toMatchObject({
            status: 'failed',
            stage: 'load',
            reason: expect.stringContaining('old load refused'),
        });
        expect(slotOf(INSTANCE_ID)).toEqual({ status: 'loading' });
        expect(statuses).toEqual([]);

        newLoad.resolve(pluginInstance(INSTANCE_ID));
        await expect(newActivation).resolves.toEqual({ status: 'active' });
        expect(slotOf(INSTANCE_ID)).toEqual({ status: 'active' });
        expect(statuses).toEqual(['active']);
    });

    // The engine retire forgot the instance while its first load was in flight, so a refused load is no
    // failure of anything the slot still describes.
    it('leaves the slot absent when the instance was forgotten while the load was pending', async () => {
        const load = Promise.withResolvers<PluginInstance>();
        mocks.loadPlugin.mockReturnValueOnce(load.promise);
        const statuses = recordSlotStatuses(INSTANCE_ID);

        const activation = activate(undefined);
        forgetRetiredPluginInstances([INSTANCE_ID]);
        load.reject(new Error('load refused'));
        await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'load' });

        expect(slotOf(INSTANCE_ID)).toBeUndefined();
        expect(statuses).toEqual(['loading']);
    });

    describe('after the rebuild unload rejected and left the load error on the slot', () => {
        async function overtakeFailingLoadWithRejectedUnload(): Promise<void> {
            const load = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(load.promise);
            mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));

            const overtaken = activate(undefined);
            const rebuild = resetExternalPluginRuntimeForGraphRebuild();
            load.reject(new Error('load refused'));
            await expect(overtaken).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
            await expect(rebuild).rejects.toThrow('bridge down');
            expect(slotOf(INSTANCE_ID)).toMatchObject({ status: 'error', message: expect.stringContaining('refused') });
        }

        it('replaces the error with loading then active, and loads once more, on the next activation', async () => {
            await overtakeFailingLoadWithRejectedUnload();
            mocks.loadPlugin.mockClear();
            const statuses = recordSlotStatuses(INSTANCE_ID);

            await expect(activate(undefined)).resolves.toEqual({ status: 'active' });

            expect(statuses).toEqual(['loading', 'active']);
            expect(slotOf(INSTANCE_ID)).toEqual({ status: 'active' });
            expect(mocks.loadPlugin).toHaveBeenCalledOnce();
        });

        // The duplicate is another instance of the same plugin: settling the overtaken activation of
        // INSTANCE_ID must act on that id alone.
        it('leaves a duplicate instance of the same plugin in another slot untouched', async () => {
            const hostState = new Map<string, Uint8Array>();
            mocks.setPluginState.mockImplementation((instanceId, bytes) => {
                hostState.set(instanceId, bytes);
                return Promise.resolve();
            });
            await expect(activate(SAVED_CHUNK, DUPLICATE_INSTANCE_ID)).resolves.toEqual({ status: 'active' });
            await expect(activate(undefined, CARRIED_INSTANCE_ID)).resolves.toEqual({ status: 'active' });
            await unloadPluginCarryingLiveState(CARRIED_INSTANCE_ID);
            const carry = carriedExternalPluginStates.get(CARRIED_INSTANCE_ID);
            expect(carry).toBeDefined();

            await overtakeFailingLoadWithRejectedUnload();
            mocks.loadPlugin.mockClear();
            await expect(activate(undefined)).resolves.toEqual({ status: 'active' });

            expect(mocks.loadPlugin.mock.calls).toEqual([[PLUGIN_ID, INSTANCE_ID]]);
            expect(slotOf(DUPLICATE_INSTANCE_ID)).toEqual({ status: 'active' });
            expect(loadedExternalInstances.has(DUPLICATE_INSTANCE_ID)).toBe(true);
            expect(hostState.get(DUPLICATE_INSTANCE_ID)).toEqual(SAVED_BYTES);
            expect(carriedExternalPluginStates.get(CARRIED_INSTANCE_ID)).toBe(carry);
        });
    });
});
