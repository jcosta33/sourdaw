import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { type PluginInstance } from '../../../repositories/pluginBridge/types';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
    type ExternalPluginActivationStatus,
} from '../../../stores/externalPluginActivationStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { beginProjectSessionPluginRetirement } from '../beginProjectSessionPluginRetirement';
import { carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { externalPluginActivationOutcomes, externalPluginActivationTasks } from '../externalPluginActivationTasks';
import { externalPluginRestoreFailures, warnedExternalPluginRestoreFailures } from '../externalPluginRestoreFailures';
import { externalPluginServiceMessages } from '../externalPluginServiceMessages';
import { loadedExternalInstances } from '../loadedExternalInstances';
import { projectSwitchLostPlugins } from '../projectSwitchLostPlugins';
import { resetExternalPluginRuntimeForGraphRebuild } from '../resetExternalPluginRuntimeForGraphRebuild';
import { LIFECYCLE_SETTLEMENT_DEADLINE_MS } from '../serializePluginLifecycle';
import { unloadPlugin } from '../unloadPlugin';
import { unloadPluginCarryingLiveState } from '../unloadPluginCarryingLiveState';

import type { unloadPlugin as unloadPluginRepoSignature } from '../../../repositories/pluginBridge/unloadPlugin';

// The native host is doubled at the IPC repository boundary, as in overtakenLoadFailureSlot.spec.ts; every
// PluginHost use case between a removal and the settled load is real. These rows pin that a removal admitted
// while a load is pending leaves the instance forgotten once the load has failed, as a removal of a loaded
// instance does.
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
const PLUGIN_ID = 'synth';
const LIVE_BYTES = new Uint8Array([108, 105, 118, 101]);

type UnloadReply = Awaited<ReturnType<typeof unloadPluginRepoSignature>>;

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

function activate() {
    return activateExternalPlugin({ pluginId: PLUGIN_ID, instanceId: INSTANCE_ID });
}

function slotOf(instanceId: string): ExternalPluginActivationStatus | undefined {
    return externalPluginActivationStore.value?.byInstanceId[instanceId];
}

/** Hold the next load so a removal can be admitted while it is pending; it is answered however the case ends. */
function holdNextLoad(): PromiseWithResolvers<PluginInstance> {
    const load = Promise.withResolvers<PluginInstance>();
    mocks.loadPlugin.mockReturnValueOnce(load.promise);
    onTestFinished(() => {
        load.resolve(pluginInstance(INSTANCE_ID));
    });
    return load;
}

/** What the instance's own entries read, none of which survive a forget. */
function recordedEntries() {
    return {
        slot: slotOf(INSTANCE_ID),
        task: externalPluginActivationTasks.has(INSTANCE_ID),
        outcome: externalPluginActivationOutcomes.has(INSTANCE_ID),
        restoreFailure: externalPluginRestoreFailures.has(INSTANCE_ID),
        warned: warnedExternalPluginRestoreFailures.has(INSTANCE_ID),
        serviceMessage: externalPluginServiceMessages.has(INSTANCE_ID),
        loaded: loadedExternalInstances.has(INSTANCE_ID),
    };
}

const FORGOTTEN = {
    slot: undefined,
    task: false,
    outcome: false,
    restoreFailure: false,
    warned: false,
    serviceMessage: false,
    loaded: false,
};

describe('a removal admitted while a load is pending, whose load then fails', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLoadedExternalPlugins();
        carriedExternalPluginStates.clear();
        projectSwitchLostPlugins.clear();
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        mocks.loadPlugin.mockImplementation((_pluginId, instanceId) => Promise.resolve(pluginInstance(instanceId)));
        mocks.getPluginState.mockResolvedValue(LIVE_BYTES);
        mocks.setPluginState.mockResolvedValue(undefined);
        mocks.unloadPlugin.mockImplementation((instanceId) =>
            Promise.resolve({
                unloadedInstanceIds: instanceId === undefined ? [...loadedExternalInstances] : [instanceId],
                errors: [],
                reports: [],
            })
        );
    });

    afterEach(() => {
        externalPluginRestoreFailures.clear();
        warnedExternalPluginRestoreFailures.clear();
        externalPluginServiceMessages.clear();
    });

    describe.each([
        ['unloadPluginCarryingLiveState', unloadPluginCarryingLiveState],
        ['keyed unloadPlugin', unloadPlugin],
    ])('through %s', (_route, unload) => {
        it('forgets the instance once both settle and sends the host no unload', async () => {
            const load = holdNextLoad();
            const activation = activate();
            externalPluginRestoreFailures.add(INSTANCE_ID);
            warnedExternalPluginRestoreFailures.add(INSTANCE_ID);
            externalPluginServiceMessages.set(INSTANCE_ID, 'out of service');
            const removal = unload(INSTANCE_ID);

            load.reject(new Error('load refused'));
            await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'load' });
            await removal;

            expect(recordedEntries()).toEqual(FORGOTTEN);
            expect(mocks.unloadPlugin).not.toHaveBeenCalled();
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
        });

        it('leaves an activation holding the id its task and slot when the instance is not loaded', async () => {
            const removal = unload(INSTANCE_ID);
            externalPluginActivationTasks.set(INSTANCE_ID, new Promise(() => {}));
            externalPluginActivationStore.set({ byInstanceId: { [INSTANCE_ID]: { status: 'loading' } } });

            await removal;

            expect(externalPluginActivationTasks.has(INSTANCE_ID)).toBe(true);
            expect(slotOf(INSTANCE_ID)).toEqual({ status: 'loading' });
        });

        it('B6: keeps the carry an earlier removal unload committed when a retried unload of the id finds it not loaded', async () => {
            await expect(activate()).resolves.toEqual({ status: 'active' });
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            const carry = carriedExternalPluginStates.get(INSTANCE_ID);
            expect(carry).toBeDefined();

            await unload(INSTANCE_ID);

            expect(carriedExternalPluginStates.get(INSTANCE_ID)).toBe(carry);
        });

        it('loads a reactivation admitted after the removal afresh, once, and leaves it its own slot', async () => {
            const load = holdNextLoad();
            const activation = activate();
            const removal = unload(INSTANCE_ID);
            const reactivation = activate();

            load.reject(new Error('load refused'));
            await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'load' });
            await removal;
            await expect(reactivation).resolves.toEqual({ status: 'active' });

            expect(mocks.loadPlugin).toHaveBeenCalledTimes(2);
            expect(slotOf(INSTANCE_ID)).toEqual({ status: 'active' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
        });

        it.each([
            [
                'graph rebuild',
                () => {
                    const rebuild = resetExternalPluginRuntimeForGraphRebuild();
                    return Promise.resolve(() => rebuild);
                },
            ],
            [
                'project session retirement',
                async () => {
                    const retirement = await beginProjectSessionPluginRetirement();
                    onTestFinished(() => {
                        retirement.reopen();
                    });
                    const retiring = retirement.retire();
                    return async () => {
                        await retiring;
                        retirement.reopen();
                    };
                },
            ],
        ])(
            'forgets the instance with no keyed native unload or carry change when overtaken by %s before the load fails',
            async (_fenceName, startRebuild) => {
                const load = holdNextLoad();
                const bulkUnload = Promise.withResolvers<UnloadReply>();
                onTestFinished(() => {
                    bulkUnload.resolve({ unloadedInstanceIds: [], errors: [], reports: [] });
                });
                mocks.unloadPlugin.mockImplementation((instanceId) => {
                    if (instanceId === undefined) {
                        return bulkUnload.promise;
                    }
                    return Promise.resolve({ unloadedInstanceIds: [], errors: [], reports: [] });
                });
                const priorCarry = { pluginId: PLUGIN_ID, stateChunk: 'cHJpb3I=' };
                carriedExternalPluginStates.set(INSTANCE_ID, priorCarry);

                const activation = activate();
                externalPluginRestoreFailures.add(INSTANCE_ID);
                warnedExternalPluginRestoreFailures.add(INSTANCE_ID);
                externalPluginServiceMessages.set(INSTANCE_ID, 'out of service');
                const removal = unload(INSTANCE_ID);
                const finishRebuild = await startRebuild();

                load.reject(new Error('load refused'));
                await expect(activation).resolves.toMatchObject({
                    status: 'failed',
                    stage: 'attach',
                    reason: expect.stringContaining('superseded'),
                });
                await removal;
                // Removal itself must forget the instance before the fence's clear runs.
                expect(recordedEntries()).toEqual(FORGOTTEN);
                expect(carriedExternalPluginStates.get(INSTANCE_ID)).toBe(priorCarry);

                bulkUnload.resolve({ unloadedInstanceIds: [], errors: [], reports: [] });
                await finishRebuild();

                expect(recordedEntries()).toEqual(FORGOTTEN);
                expect(mocks.unloadPlugin.mock.calls).toEqual([[undefined]]);
                expect(mocks.getPluginState).not.toHaveBeenCalled();
                expect(carriedExternalPluginStates.get(INSTANCE_ID)).toBe(priorCarry);
            }
        );

        it('leaves a successor activation loaded and active when a let-go load fails after the fence deadline', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            onTestFinished(() => {
                vi.useRealTimers();
            });
            const oldLoad = holdNextLoad();
            const newLoad = Promise.withResolvers<PluginInstance>();
            onTestFinished(() => {
                newLoad.resolve(pluginInstance(INSTANCE_ID));
            });
            mocks.loadPlugin.mockReturnValueOnce(newLoad.promise);

            const oldActivation = activate();
            const removal = unload(INSTANCE_ID);
            const rebuild = resetExternalPluginRuntimeForGraphRebuild();

            await vi.advanceTimersByTimeAsync(LIFECYCLE_SETTLEMENT_DEADLINE_MS);
            vi.useRealTimers();
            await rebuild;
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);

            const newActivation = activate();
            await vi.waitFor(() => expect(mocks.loadPlugin).toHaveBeenCalledTimes(2));
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(slotOf(INSTANCE_ID)).toEqual({ status: 'loading' });

            oldLoad.reject(new Error('old load refused'));
            await expect(oldActivation).resolves.toMatchObject({ status: 'failed', stage: 'load' });
            await removal;

            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(slotOf(INSTANCE_ID)).toEqual({ status: 'loading' });

            newLoad.resolve(pluginInstance(INSTANCE_ID));
            await expect(newActivation).resolves.toEqual({ status: 'active' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(slotOf(INSTANCE_ID)).toEqual({ status: 'active' });
            expect(mocks.unloadPlugin.mock.calls).toEqual([[undefined]]);
        });
    });
});
