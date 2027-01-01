import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { type PluginInstance } from '../../../repositories/pluginBridge/types';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../../stores/externalPluginActivationStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { beginProjectSessionPluginRetirement } from '../beginProjectSessionPluginRetirement';
import { carriedExternalPluginStateFence, carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { externalPluginRestoreFailures } from '../externalPluginRestoreFailures';
import { externalPluginServiceMessages } from '../externalPluginServiceMessages';
import { failUnresponsiveExternalPlugins } from '../failUnresponsiveExternalPlugins';
import { forgetRetiredPluginInstances } from '../forgetRetiredPluginInstances';
import { loadedExternalInstances } from '../loadedExternalInstances';
import { markExternalPluginEngineAttached } from '../markExternalPluginEngineAttached';
import { markExternalPluginRestoreFailure } from '../markExternalPluginRestoreFailure';
import { PENDING_UNLOAD_WAIT_TIMEOUT_MS } from '../pendingUnloadWaitTimeout';
import { pluginUnresponsiveMessage } from '../pluginUnresponsiveMessage';
import { preservationReason } from '../preservationReason';
import { projectSwitchLostPlugins } from '../projectSwitchLostPlugins';
import { readExternalPluginStatesBeforeEngineRetire } from '../readExternalPluginStatesBeforeEngineRetire';
import { resetExternalPluginRuntimeForGraphRebuild } from '../resetExternalPluginRuntimeForGraphRebuild';
import { restorePluginState } from '../restorePluginState';
import { LIFECYCLE_SETTLEMENT_DEADLINE_MS } from '../serializePluginLifecycle';
import { settleProjectSwitchPluginTeardown } from '../settleProjectSwitchPluginTeardown';
import { unloadPlugin } from '../unloadPlugin';
import { unloadPluginCarryingLiveState } from '../unloadPluginCarryingLiveState';
import { unloadPluginsBeforeProjectSwitch } from '../unloadPluginsBeforeProjectSwitch';

import type { unloadPlugin as unloadPluginRepoSignature } from '../../../repositories/pluginBridge/unloadPlugin';

// The native host is doubled at the IPC repository boundary; every PluginHost
// use case between a teardown and the next activation is real. The double's
// live state ("live") differs from the project chunk ("saved"), so what the
// reactivation hands `setPluginState` says which one survived the teardown.
const mocks = vi.hoisted(() => ({
    loadPlugin: vi.fn<(pluginId: string, instanceId: string) => Promise<PluginInstance>>(),
    getPluginState: vi.fn<(instanceId: string) => Promise<Uint8Array>>(),
    setPluginState: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    unloadPlugin: vi.fn<typeof unloadPluginRepoSignature>(),
    notifyUser: vi.fn<(message: string, level?: string) => void>(),
}));

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: mocks.loadPlugin }));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({ getPluginState: mocks.getPluginState }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: mocks.setPluginState }));
vi.mock('../../../repositories/pluginBridge/unloadPlugin', () => ({ unloadPlugin: mocks.unloadPlugin }));
vi.mock('../../../repositories/pluginBridge/onPluginLatencyChanged', () => ({
    onPluginLatencyChanged: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: vi.fn() } }));

const INSTANCE_ID = 'inst-1';
const PLUGIN_ID = 'synth';
const PLUGIN_NAME = 'Poly Synth';
// base64 'c2F2ZWQ=' is "saved"; 'bGl2ZQ==' is "live".
const SAVED_CHUNK = 'c2F2ZWQ=';
const SAVED_BYTES = new Uint8Array([115, 97, 118, 101, 100]);
const LIVE_BYTES = new Uint8Array([108, 105, 118, 101]);
// "newer": live state the plugin reached after an earlier read.
const NEWER_LIVE_BYTES = new Uint8Array([110, 101, 119, 101, 114]);
const OTHER_INSTANCE_ID = 'inst-2';
// "live-2": the second instance's own live state, distinct from the first's.
const OTHER_LIVE_BYTES = new Uint8Array([108, 105, 118, 101, 45, 50]);

function pluginInstance(instanceId = INSTANCE_ID): PluginInstance {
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

function activate(stateChunk: string | undefined, pluginId = PLUGIN_ID, instanceId = INSTANCE_ID) {
    return activateExternalPlugin({ pluginId, pluginName: PLUGIN_NAME, instanceId, stateChunk });
}

/** Load both instances with the project chunk; each reports its own live state. */
async function activateBothAndEdit(): Promise<void> {
    mocks.getPluginState.mockImplementation((instanceId) =>
        Promise.resolve(instanceId === INSTANCE_ID ? LIVE_BYTES : OTHER_LIVE_BYTES)
    );
    await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
    await expect(activate(SAVED_CHUNK, PLUGIN_ID, OTHER_INSTANCE_ID)).resolves.toEqual({ status: 'active' });
    mocks.setPluginState.mockClear();
}

/** Reactivate both instances and report what each was restored with. */
async function reactivateBoth(): Promise<unknown[]> {
    await activate(SAVED_CHUNK);
    await activate(SAVED_CHUNK, PLUGIN_ID, OTHER_INSTANCE_ID);
    return mocks.setPluginState.mock.calls;
}

/** Load once with the project chunk, then forget that restore so only the reactivation's is observed. */
async function activateAndEdit(stateChunk: string | undefined): Promise<void> {
    await expect(activate(stateChunk)).resolves.toEqual({ status: 'active' });
    mocks.setPluginState.mockClear();
}

function warnings(): string[] {
    return mocks.notifyUser.mock.calls.filter(([, level]) => level === 'warning').map(([message]) => message);
}

describe('live plugin state across an app-initiated teardown', () => {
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
        vi.useRealTimers();
    });

    describe('device removal', () => {
        // Remove, Undo, Redo: the Redo's unload is admitted while the Undo's activation still waits.
        it('does not reload a waiting reactivation once a later unload of the instance is admitted', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const nativeUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(nativeUnload.promise);

            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledOnce());
            const reactivation = activate(SAVED_CHUNK);
            const secondRemoval = unloadPluginCarryingLiveState(INSTANCE_ID);
            nativeUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
            await Promise.all([removal, secondRemoval]);

            await expect(reactivation).resolves.toMatchObject({ status: 'failed', stage: 'load' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);
            expect(mocks.loadPlugin).toHaveBeenCalledOnce();
        });

        // Remove and Undo while the instance's first load is still in flight: the removal's unload
        // queues behind that load, so the Undo must wait for the unload rather than join the load.
        it('reloads an instance whose removal and Undo both land while its first load is in flight', async () => {
            const nativeLoad = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(nativeLoad.promise);

            const firstActivation = activate(SAVED_CHUNK);
            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            const reactivation = activate(SAVED_CHUNK);
            nativeLoad.resolve(pluginInstance());
            await Promise.all([firstActivation, removal]);

            await expect(reactivation).resolves.toEqual({ status: 'active' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(mocks.loadPlugin).toHaveBeenCalledTimes(2);
        });

        // The removal's unload queues behind the first load, and that load's restore queues behind the
        // unload, so the restore reaches a native host that no longer holds the instance.
        it('writes no restore failure for an instance removed while its first load was in flight', async () => {
            const nativeLoad = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(nativeLoad.promise);
            mocks.setPluginState.mockImplementation((instanceId) => {
                if (loadedExternalInstances.has(instanceId)) {
                    return Promise.resolve();
                }
                return Promise.reject(new Error(`unknown plugin instance ${instanceId}`));
            });

            const firstActivation = activate(SAVED_CHUNK);
            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            nativeLoad.resolve(pluginInstance());
            await removal;

            await expect(firstActivation).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(mocks.setPluginState).toHaveBeenCalledOnce();
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]?.status).not.toBe('error');
        });

        // A rejected unload settles the wait too: the instance's fate is the unload's caller's to report.
        it('reactivates after a pending unload of the instance rejects', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const nativeUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(nativeUnload.promise);

            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledOnce());
            const reactivation = activate(SAVED_CHUNK);
            nativeUnload.reject(new Error('native unload failed'));
            await expect(removal).rejects.toThrow('native unload failed');

            await expect(reactivation).resolves.toEqual({ status: 'active' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
        });

        it('writes no restore failure for a restore retry the runtime clear overtook', async () => {
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
            await expect(activate(SAVED_CHUNK)).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            const retryWrite = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(retryWrite.promise);

            const retry = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledTimes(2));
            clearLoadedExternalPlugins();
            retryWrite.reject(new Error(`unknown plugin instance ${INSTANCE_ID}`));

            await expect(retry).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]?.status).not.toBe('error');
        });

        it('answers superseded when the restore an earlier removal overtook resolves', async () => {
            const nativeLoad = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(nativeLoad.promise);

            const firstActivation = activate(SAVED_CHUNK);
            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            nativeLoad.resolve(pluginInstance());
            await removal;

            await expect(firstActivation).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(mocks.setPluginState).toHaveBeenCalledOnce();
        });

        it('answers superseded when a restore retry the runtime clear overtook resolves', async () => {
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
            await expect(activate(SAVED_CHUNK)).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            const retryWrite = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(retryWrite.promise);

            const retry = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledTimes(2));
            clearLoadedExternalPlugins();
            retryWrite.resolve();

            await expect(retry).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]?.status).not.toBe('active');
        });

        // An engine retire forgets the instance without ending the graph generation.
        it('writes no restore failure for a restore retry an engine retire forgot', async () => {
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
            await expect(activate(SAVED_CHUNK)).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            const retryWrite = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(retryWrite.promise);

            const retry = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledTimes(2));
            forgetRetiredPluginInstances([INSTANCE_ID]);
            retryWrite.reject(new Error(`unknown plugin instance ${INSTANCE_ID}`));

            await expect(retry).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]?.status).not.toBe('error');
        });

        // A rebuild ends the generation, then waits on the retry before it unloads and clears anything.
        it('marks a restore retry a graph rebuild is waiting on so the rebuild carries no defaults', async () => {
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
            await expect(activate(SAVED_CHUNK)).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            externalPluginRestoreFailures.clear();
            const retryWrite = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(retryWrite.promise);
            const nativeUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(nativeUnload.promise);

            const retry = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledTimes(2));
            const rebuild = resetExternalPluginRuntimeForGraphRebuild();
            // A failed assertion must not leave the rebuild fence holding every later case.
            onTestFinished(async () => {
                nativeUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
                await rebuild;
            });
            retryWrite.reject(new Error('chunk rejected again'));

            await expect(retry).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(true);
            nativeUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
            await rebuild;
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
        });

        it('marks a first-load restore a graph rebuild is waiting on so the rebuild carries no defaults', async () => {
            const firstWrite = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(firstWrite.promise);
            const nativeUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(nativeUnload.promise);

            const activation = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
            const rebuild = resetExternalPluginRuntimeForGraphRebuild();
            // A failed assertion must not leave the rebuild fence holding every later case.
            onTestFinished(async () => {
                nativeUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
                await rebuild;
            });
            firstWrite.reject(new Error('chunk rejected'));

            await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(true);
            nativeUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
            await rebuild;
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
        });

        it('leaves a newer activation of the id unmarked when the forgotten one restores into nothing', async () => {
            const firstWrite = Promise.withResolvers<void>();
            const secondWrite = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(secondWrite.promise);
            // A failed assertion must not leave the instance's lifecycle turn held for later cases.
            onTestFinished(() => {
                firstWrite.resolve();
                secondWrite.resolve();
            });

            const firstActivation = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
            forgetRetiredPluginInstances([INSTANCE_ID]);
            // The newer load queues behind the forgotten activation's restore on the instance's lifecycle.
            const newerActivation = activate(SAVED_CHUNK);
            firstWrite.reject(new Error(`unknown plugin instance ${INSTANCE_ID}`));

            await expect(firstActivation).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]?.status).not.toBe('error');
            secondWrite.resolve();
            await expect(newerActivation).resolves.toEqual({ status: 'active' });
        });

        // A graph rebuild or whole-runtime clear admitted while the activation waits owns the instance.
        it('does not reload a waiting reactivation once the runtime is cleared', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const nativeUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(nativeUnload.promise);

            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledOnce());
            const reactivation = activate(SAVED_CHUNK);
            clearLoadedExternalPlugins();
            nativeUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
            await removal;

            await expect(reactivation).resolves.toMatchObject({ status: 'failed', stage: 'load' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);
            expect(mocks.loadPlugin).toHaveBeenCalledOnce();
        });

        it.each([
            ['saved', SAVED_CHUNK],
            ['never saved', undefined],
        ])('restores the live bytes, not the project chunk, on reactivation (%s)', async (_label, chunk) => {
            await activateAndEdit(chunk);

            await unloadPluginCarryingLiveState(INSTANCE_ID);
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);
            await expect(activate(chunk)).resolves.toEqual({ status: 'active' });

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
            // Consumed once: a second teardown that carries nothing gets the project chunk.
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
        });

        it('leaves the plain unload carrying nothing', async () => {
            await activateAndEdit(SAVED_CHUNK);

            await unloadPlugin(INSTANCE_ID);
            await activate(SAVED_CHUNK);

            expect(mocks.getPluginState).not.toHaveBeenCalled();
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('warns by plugin name and falls back to the project chunk when the read rejects', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.getPluginState.mockRejectedValueOnce(new Error('pending parameter writes awaiting audio processing'));

            await unloadPluginCarryingLiveState(INSTANCE_ID);
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);
            await activate(SAVED_CHUNK);

            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('does not call a plugin with no device name by its id when the read rejects', async () => {
            await activateExternalPlugin({ pluginId: PLUGIN_ID, instanceId: INSTANCE_ID, stateChunk: SAVED_CHUNK });
            mocks.getPluginState.mockRejectedValueOnce(new Error('control lock timed out'));

            await unloadPluginCarryingLiveState(INSTANCE_ID);

            expect(warnings()).toEqual([
                'Unsaved edits in a plugin could not be read before unloading — the plugin comes back without them.',
            ]);
        });

        it('names two lost devices of the same name once', async () => {
            await activateBothAndEdit();
            mocks.getPluginState.mockRejectedValue(new Error('control lock timed out'));

            const retirement = await beginProjectSessionPluginRetirement();
            await retirement.retire();
            retirement.reopen();

            expect(warnings()).toEqual([
                `Unsaved edits in ${PLUGIN_NAME} could not be read before unloading — the plugin comes back without them.`,
            ]);
        });

        it.each([
            ['saved', SAVED_CHUNK, [[INSTANCE_ID, SAVED_BYTES]]],
            ['never saved', undefined, []],
        ])(
            'completes the teardown and warns when the read never settles (%s)',
            async (_label, chunk, expectedRestores) => {
                await activateAndEdit(chunk);
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                const lateRead = Promise.withResolvers<Uint8Array>();
                mocks.getPluginState.mockReturnValueOnce(lateRead.promise);

                const teardown = unloadPluginCarryingLiveState(INSTANCE_ID);
                await vi.advanceTimersByTimeAsync(5_000);
                await teardown;
                vi.useRealTimers();

                expect(mocks.unloadPlugin).toHaveBeenCalledWith(INSTANCE_ID);
                expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
                // An answer after the deadline must carry nothing.
                lateRead.resolve(LIVE_BYTES);
                await activate(chunk);
                expect(mocks.setPluginState.mock.calls).toEqual(expectedRestores);
            }
        );

        it.each([
            ['reports an error', () => Promise.resolve({ unloadedInstanceIds: [], errors: ['busy'], reports: [] })],
            ['rejects', () => Promise.reject(new Error('bridge down'))],
        ])('keeps no carry when the unload %s', async (_label, failedUnload) => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.unloadPlugin.mockImplementationOnce(failedUnload);

            await expect(unloadPluginCarryingLiveState(INSTANCE_ID)).rejects.toThrow();
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            // The instance survives, so a later non-carrying teardown is what destroys it.
            await unloadPlugin(INSTANCE_ID);
            await activate(SAVED_CHUNK);

            expect(carriedExternalPluginStates.size).toBe(0);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('carries nothing and warns nothing when the read returns no bytes', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.getPluginState.mockResolvedValueOnce(new Uint8Array());

            await unloadPluginCarryingLiveState(INSTANCE_ID);
            expect(carriedExternalPluginStates.size).toBe(0);
            await activate(SAVED_CHUNK);

            expect(mocks.notifyUser).not.toHaveBeenCalled();
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('carries nothing when a restore failure is marked while the read is pending', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const heldRead = Promise.withResolvers<Uint8Array>();
            mocks.getPluginState.mockReturnValueOnce(heldRead.promise);
            // Answer however the case ends, so a held read cannot leak into later cases.
            onTestFinished(() => heldRead.resolve(LIVE_BYTES));

            const teardown = unloadPluginCarryingLiveState(INSTANCE_ID);
            await vi.waitFor(() => expect(mocks.getPluginState).toHaveBeenCalledOnce());
            markExternalPluginRestoreFailure(INSTANCE_ID);
            heldRead.resolve(LIVE_BYTES);
            await teardown;

            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);
            expect(carriedExternalPluginStates.size).toBe(0);
            await activate(SAVED_CHUNK);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it.each([
            ['the removal unload', () => unloadPluginCarryingLiveState(INSTANCE_ID)],
            [
                'the engine retire',
                async () => {
                    const reading = await readExternalPluginStatesBeforeEngineRetire();
                    reading.commit([INSTANCE_ID]);
                    forgetRetiredPluginInstances([INSTANCE_ID]);
                },
            ],
        ])('reads nothing for an instance marked as a failed restore before %s', async (_label, teardown) => {
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
            await expect(activate(SAVED_CHUNK)).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(true);
            mocks.setPluginState.mockClear();
            // A read reaching the bridge would reject and warn the user.
            mocks.getPluginState.mockRejectedValue(new Error('control lock timed out'));

            await teardown();
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);

            expect(mocks.getPluginState).not.toHaveBeenCalled();
            expect(carriedExternalPluginStates.size).toBe(0);
            expect(warnings()).toEqual([]);
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('reads nothing for an instance whose activation is still pending', async () => {
            const load = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(load.promise);
            const activation = activate(SAVED_CHUNK);

            const teardown = unloadPluginCarryingLiveState(INSTANCE_ID);
            load.resolve(pluginInstance());
            await teardown;
            await activation;

            expect(mocks.getPluginState).not.toHaveBeenCalled();
            expect(carriedExternalPluginStates.size).toBe(0);
            expect(warnings()).toEqual([]);
        });

        it('drops the carry when the whole runtime unloads for a project replacement', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);

            // Discard changes, Open, New and template load all replace the
            // project through the unkeyed unload; the reloaded device keeps its
            // persisted instance id.
            await unloadPlugin();
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it.each([
            ['rejects', () => Promise.reject(new Error('bridge down'))],
            ['reports an error', () => Promise.resolve({ unloadedInstanceIds: [], errors: ['busy'], reports: [] })],
        ])('drops the carry when the whole-runtime unload %s', async (_label, failedUnload) => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(true);
            mocks.unloadPlugin.mockImplementationOnce(failedUnload);

            await expect(unloadPlugin()).rejects.toThrow();
            expect(carriedExternalPluginStates.size).toBe(0);
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('discards a read batch started before a failed whole-runtime unload', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const reading = await readExternalPluginStatesBeforeEngineRetire();
            mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));

            await expect(unloadPlugin()).rejects.toThrow('bridge down');
            reading.commit([INSTANCE_ID]);

            expect(carriedExternalPluginStates.size).toBe(0);
            await unloadPlugin(INSTANCE_ID);
            await activate(SAVED_CHUNK);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });
    });

    describe('project switch', () => {
        it('restores the live bytes, not the project chunk, when the switch is refused', async () => {
            await activateAndEdit(SAVED_CHUNK);

            await unloadPluginsBeforeProjectSwitch();
            expect(loadedExternalInstances.size).toBe(0);
            settleProjectSwitchPluginTeardown('refused');
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
            expect(warnings()).toEqual([]);
        });

        it("keeps the outgoing project's removal carry when the switch is refused", async () => {
            await activateBothAndEdit();
            await unloadPluginCarryingLiveState(OTHER_INSTANCE_ID);

            await unloadPluginsBeforeProjectSwitch();
            settleProjectSwitchPluginTeardown('refused');

            expect(await reactivateBoth()).toEqual([
                [INSTANCE_ID, LIVE_BYTES],
                [OTHER_INSTANCE_ID, OTHER_LIVE_BYTES],
            ]);
        });

        it('lets a Play before the switch consume the carry', async () => {
            await activateAndEdit(SAVED_CHUNK);

            await unloadPluginsBeforeProjectSwitch();
            // The outgoing project's strips rebuilt by a Play landing before the switch.
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
        });

        it('drops every carry, the removal carries included, when the switch happens', async () => {
            await activateBothAndEdit();
            await unloadPluginCarryingLiveState(OTHER_INSTANCE_ID);

            await unloadPluginsBeforeProjectSwitch();
            settleProjectSwitchPluginTeardown('switched');

            expect(carriedExternalPluginStates.size).toBe(0);
            expect(await reactivateBoth()).toEqual([
                [INSTANCE_ID, SAVED_BYTES],
                [OTHER_INSTANCE_ID, SAVED_BYTES],
            ]);
        });

        it('warns by plugin name about an unreadable instance only when the switch is refused', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.getPluginState.mockRejectedValueOnce(new Error('control lock timed out'));

            await unloadPluginsBeforeProjectSwitch();
            expect(warnings()).toEqual([]);
            settleProjectSwitchPluginTeardown('refused');
            await activate(SAVED_CHUNK);

            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('says nothing about an unreadable instance when the switch happens', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.getPluginState.mockRejectedValueOnce(new Error('control lock timed out'));

            await unloadPluginsBeforeProjectSwitch();
            settleProjectSwitchPluginTeardown('switched');
            settleProjectSwitchPluginTeardown('refused');

            expect(warnings()).toEqual([]);
        });

        it('carries nothing for an instance a failed unload left loaded', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));

            await expect(unloadPluginsBeforeProjectSwitch()).rejects.toThrow('bridge down');
            settleProjectSwitchPluginTeardown('refused');

            expect(carriedExternalPluginStates.size).toBe(0);
            expect(warnings()).toEqual([]);
        });

        describe('when the unload tears one instance down and reports an error for the other', () => {
            function unloadOnlyFirstInstance(): void {
                mocks.unloadPlugin.mockImplementationOnce(() =>
                    Promise.resolve({
                        unloadedInstanceIds: [INSTANCE_ID],
                        errors: [`${OTHER_INSTANCE_ID} is busy`],
                        reports: [],
                    })
                );
            }

            it('carries the torn-down instance and nothing for the one left loaded', async () => {
                await activateBothAndEdit();
                unloadOnlyFirstInstance();

                await expect(unloadPluginsBeforeProjectSwitch()).rejects.toThrow(`${OTHER_INSTANCE_ID} is busy`);
                settleProjectSwitchPluginTeardown('refused');

                expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);
                expect(loadedExternalInstances.has(OTHER_INSTANCE_ID)).toBe(true);
                expect([...carriedExternalPluginStates.keys()]).toEqual([INSTANCE_ID]);
                await activate(SAVED_CHUNK);
                expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
                expect(warnings()).toEqual([]);
            });

            it('warns about the torn-down instance whose state could not be read', async () => {
                await activateBothAndEdit();
                mocks.getPluginState.mockImplementation((instanceId) => {
                    if (instanceId === INSTANCE_ID) {
                        return Promise.reject(new Error('control lock timed out'));
                    }
                    return Promise.resolve(OTHER_LIVE_BYTES);
                });
                unloadOnlyFirstInstance();

                await expect(unloadPluginsBeforeProjectSwitch()).rejects.toThrow(`${OTHER_INSTANCE_ID} is busy`);
                expect(warnings()).toEqual([]);
                settleProjectSwitchPluginTeardown('refused');
                await activate(SAVED_CHUNK);

                expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
                expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
            });
        });
    });

    describe('graph repair', () => {
        it.each([
            ['saved', SAVED_CHUNK],
            ['never saved', undefined],
        ])('restores the live bytes on reactivation (%s)', async (_label, chunk) => {
            await activateAndEdit(chunk);

            await resetExternalPluginRuntimeForGraphRebuild();
            expect(loadedExternalInstances.size).toBe(0);
            await activate(chunk);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
        });

        it('warns and falls back to the project chunk when the read rejects', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.getPluginState.mockRejectedValueOnce(new Error('control lock timed out'));

            await resetExternalPluginRuntimeForGraphRebuild();
            await activate(SAVED_CHUNK);

            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it.each([
            ['reports an error', () => Promise.resolve({ unloadedInstanceIds: [], errors: ['busy'], reports: [] })],
            ['rejects', () => Promise.reject(new Error('bridge down'))],
        ])('keeps no carry when the unload %s', async (_label, failedUnload) => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.unloadPlugin.mockImplementationOnce(failedUnload);

            await expect(resetExternalPluginRuntimeForGraphRebuild()).rejects.toThrow();
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(carriedExternalPluginStates.size).toBe(0);
            // The instance survives, so a later non-carrying teardown is what destroys it.
            await unloadPlugin(INSTANCE_ID);
            await activate(SAVED_CHUNK);

            expect(carriedExternalPluginStates.size).toBe(0);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        // The restore settles the marker while the rebuild waits, so its task must not outlive it
        // when the rebuild's whole-runtime unload then fails and leaves the instance loaded.
        describe('an activation a rebuild waited on, whose unload then rejects', () => {
            type RestorePath = 'first load' | 'restore retry';

            /** Hold the project chunk's restore (first load, or the retry of a rejected one) and start the rebuild. */
            async function holdRestoreAndRebuild(path: RestorePath) {
                if (path === 'restore retry') {
                    mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
                    await activate(SAVED_CHUNK);
                }
                const heldRestore = Promise.withResolvers<void>();
                mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
                // Release the held restore however the case ends, so it cannot leak into later cases.
                onTestFinished(() => heldRestore.resolve());
                mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));

                const activation = activate(SAVED_CHUNK);
                await vi.waitFor(() =>
                    expect(mocks.setPluginState).toHaveBeenCalledTimes(path === 'first load' ? 1 : 2)
                );
                const rebuild = resetExternalPluginRuntimeForGraphRebuild();
                return { heldRestore, activation, rebuild };
            }

            it.each<RestorePath>(['first load', 'restore retry'])(
                'reads the live state of the instance its accepted %s settled',
                async (path) => {
                    const { heldRestore, activation, rebuild } = await holdRestoreAndRebuild(path);
                    heldRestore.resolve();
                    await expect(activation).resolves.toEqual({ status: 'active' });
                    await expect(rebuild).rejects.toThrow('bridge down');
                    expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);

                    await unloadPluginCarryingLiveState(INSTANCE_ID);

                    expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(true);
                }
            );

            it.each<RestorePath>(['first load', 'restore retry'])(
                'retries the chunk its rejected %s left unrestored',
                async (path) => {
                    const { heldRestore, activation, rebuild } = await holdRestoreAndRebuild(path);
                    heldRestore.reject(new Error('chunk rejected'));
                    await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
                    await expect(rebuild).rejects.toThrow('bridge down');
                    const restoresBefore = mocks.setPluginState.mock.calls.length;

                    await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

                    expect(mocks.setPluginState).toHaveBeenCalledTimes(restoresBefore + 1);
                    expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
                }
            );

            // Its plugin may hold defaults with no marker: the task is what makes a read preserve the stored chunk.
            it('keeps reporting restore-pending for a carried restore the rebuild overtook', async () => {
                await activateAndEdit(SAVED_CHUNK);
                await unloadPluginCarryingLiveState(INSTANCE_ID);
                const heldRestore = Promise.withResolvers<void>();
                mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
                // Release the held restore however the case ends, so it cannot leak into later cases.
                onTestFinished(() => heldRestore.resolve());
                mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));

                const superseded = activate(SAVED_CHUNK);
                await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
                const rebuild = resetExternalPluginRuntimeForGraphRebuild();
                heldRestore.resolve();
                await expect(superseded).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
                await expect(rebuild).rejects.toThrow('bridge down');

                expect(preservationReason(INSTANCE_ID)).toBe('restore-pending');
            });

            // The load answers superseded and its task stays registered, so a read still preserves the stored chunk.
            it('keeps reporting restore-pending for a load the rebuild overtook', async () => {
                const load = Promise.withResolvers<PluginInstance>();
                mocks.loadPlugin.mockReturnValueOnce(load.promise);
                mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));

                const superseded = activate(SAVED_CHUNK);
                const rebuild = resetExternalPluginRuntimeForGraphRebuild();
                load.resolve(pluginInstance());
                await expect(superseded).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
                await expect(rebuild).rejects.toThrow('bridge down');

                expect(preservationReason(INSTANCE_ID)).toBe('restore-pending');
            });

            // The next activation of an instance whose activation a rebuild overtook, with the same input.
            // Newest user state wins: carried live edits over the saved chunk, and a carry the plugin
            // accepted is the plugin's state, so the chunk never lands over it. Every next activation
            // answers active and shows an active slot; none leaves a carry behind or the instance
            // restore-pending. A rejected carry is the only notice, and it fires once.
            //
            // overtaken input | overtaken at   | unload  | next activation                | plugin ends on | notices
            // none            | load fails     | clears  | loads afresh                   | defaults       | 0
            // none            | load fails     | rejects | loads afresh                   | defaults       | 0
            // none            | load succeeds  | clears  | loads afresh                   | defaults       | 0
            // none            | load succeeds  | rejects | publishes the held load        | defaults       | 0
            // chunk           | load fails     | clears  | loads afresh, restores chunk   | saved          | 0
            // chunk           | load fails     | rejects | loads afresh, restores chunk   | saved          | 0
            // chunk           | load succeeds  | clears  | loads afresh, restores chunk   | saved          | 0
            // chunk           | load succeeds  | rejects | publishes, restores chunk      | saved          | 0
            // carry (+chunk)  | load fails     | clears  | loads afresh, restores carry   | live           | 0
            // carry (+chunk)  | load fails     | rejects | loads afresh, restores carry   | live           | 0
            // carry (+chunk)  | load succeeds  | clears  | loads afresh, restores carry   | live           | 0
            // carry (+chunk)  | load succeeds  | rejects | publishes, restores carry      | live           | 0
            // carry (+chunk)  | carry accepted | clears  | loads afresh, restores carry   | live           | 0
            // carry (+chunk)  | carry accepted | rejects | consumes the carry, no restore | live           | 0
            // carry           | carry rejected | clears  | loads afresh, restores the     | what the       | 1
            //                 |                |         | plugin state the rebuild read  | plugin held    |
            // carry           | carry rejected | rejects | answers the settled activation | what it held   | 1
            // carry + chunk   | carry rejected | clears  | loads afresh, restores chunk   | saved          | 1
            // carry + chunk   | carry rejected | rejects | retries the chunk              | saved          | 1
            type OvertakenInput = 'none' | 'chunk' | 'carry' | 'carry + chunk';
            type OvertakenAt = 'load fails' | 'load succeeds' | 'carry accepted' | 'carry rejected';
            type OvertakenCell = Readonly<{
                input: OvertakenInput;
                at: OvertakenAt;
                unload: 'clears' | 'rejects';
                loads: number;
                restores: readonly Uint8Array[];
                notices: number;
                /** What the fake host's instance holds once the next activation settled; undefined is its defaults. */
                holds: Uint8Array | undefined;
            }>;

            /** One table row: the overtaken activation, then what the next activation loads, restores and reports. */
            function row(
                input: OvertakenInput,
                at: OvertakenAt,
                unload: 'clears' | 'rejects',
                loads: number,
                restores: readonly Uint8Array[],
                notices: number,
                holds: Uint8Array | undefined
            ): OvertakenCell {
                return { input, at, unload, loads, restores, notices, holds };
            }

            function chunkOf({ input }: OvertakenCell): string | undefined {
                return input === 'chunk' || input === 'carry + chunk' ? SAVED_CHUNK : undefined;
            }

            /** A rejected carry with no chunk behind it leaves nothing to restore, so that activation finishes active. */
            function answerOf({ input, at }: OvertakenCell): object {
                if (input === 'carry' && at === 'carry rejected') {
                    return { status: 'active' };
                }
                return { status: 'failed', reason: expect.stringContaining('superseded') };
            }

            const overtakenCells: OvertakenCell[] = [
                row('none', 'load fails', 'clears', 1, [], 0, undefined),
                row('none', 'load fails', 'rejects', 1, [], 0, undefined),
                row('none', 'load succeeds', 'clears', 1, [], 0, undefined),
                row('none', 'load succeeds', 'rejects', 0, [], 0, undefined),
                row('chunk', 'load fails', 'clears', 1, [SAVED_BYTES], 0, SAVED_BYTES),
                row('chunk', 'load fails', 'rejects', 1, [SAVED_BYTES], 0, SAVED_BYTES),
                row('chunk', 'load succeeds', 'clears', 1, [SAVED_BYTES], 0, SAVED_BYTES),
                row('chunk', 'load succeeds', 'rejects', 0, [SAVED_BYTES], 0, SAVED_BYTES),
                row('carry', 'load fails', 'clears', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry', 'load fails', 'rejects', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry', 'load succeeds', 'clears', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry', 'load succeeds', 'rejects', 0, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry', 'carry accepted', 'clears', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry', 'carry accepted', 'rejects', 0, [], 0, LIVE_BYTES),
                row('carry', 'carry rejected', 'clears', 1, [NEWER_LIVE_BYTES], 1, NEWER_LIVE_BYTES),
                row('carry', 'carry rejected', 'rejects', 0, [], 1, undefined),
                row('carry + chunk', 'load fails', 'clears', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry + chunk', 'load fails', 'rejects', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry + chunk', 'load succeeds', 'clears', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry + chunk', 'load succeeds', 'rejects', 0, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry + chunk', 'carry accepted', 'clears', 1, [LIVE_BYTES], 0, LIVE_BYTES),
                row('carry + chunk', 'carry accepted', 'rejects', 0, [], 0, LIVE_BYTES),
                row('carry + chunk', 'carry rejected', 'clears', 1, [SAVED_BYTES], 1, SAVED_BYTES),
                row('carry + chunk', 'carry rejected', 'rejects', 0, [SAVED_BYTES], 1, SAVED_BYTES),
            ];

            /** The state each loaded instance of the fake host holds; an absent entry is the plugin's defaults. */
            const hostState = new Map<string, Uint8Array>();

            function installHostDouble(): void {
                hostState.clear();
                mocks.setPluginState.mockImplementation((instanceId, bytes) => {
                    hostState.set(instanceId, bytes);
                    return Promise.resolve();
                });
                mocks.unloadPlugin.mockImplementation((instanceId) => {
                    const unloadedInstanceIds = instanceId === undefined ? [...loadedExternalInstances] : [instanceId];
                    for (const id of unloadedInstanceIds) {
                        hostState.delete(id);
                    }
                    return Promise.resolve({ unloadedInstanceIds, errors: [], reports: [] });
                });
            }

            /** Hold the step the rebuild overtakes, start the rebuild there, then settle the step as the cell says. */
            async function overtakeActivation(cell: OvertakenCell): Promise<void> {
                installHostDouble();
                const chunk = chunkOf(cell);
                if (cell.input === 'carry' || cell.input === 'carry + chunk') {
                    await activateAndEdit(chunk);
                    await unloadPluginCarryingLiveState(INSTANCE_ID);
                }
                // What the plugin reports to any read from here on, distinct from the carry and the chunk.
                mocks.getPluginState.mockResolvedValue(NEWER_LIVE_BYTES);
                if (cell.unload === 'rejects') {
                    mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));
                }
                const heldLoad = Promise.withResolvers<PluginInstance>();
                const heldRestore = Promise.withResolvers<void>();
                // Release the held restore however the case ends, so it cannot leak into later cases.
                onTestFinished(() => heldRestore.resolve());
                mocks.loadPlugin.mockClear();
                mocks.setPluginState.mockClear();
                mocks.unloadPlugin.mockClear();
                const holdsLoad = cell.at === 'load fails' || cell.at === 'load succeeds';
                if (holdsLoad) {
                    mocks.loadPlugin.mockReturnValueOnce(heldLoad.promise);
                } else {
                    mocks.setPluginState.mockImplementationOnce((instanceId, bytes) =>
                        heldRestore.promise.then(() => {
                            hostState.set(instanceId, bytes);
                            return undefined;
                        })
                    );
                }
                const heldStep = holdsLoad ? mocks.loadPlugin : mocks.setPluginState;

                const overtaken = activate(chunk);
                // Attached before the rebuild waits on the same task, so it runs first when the task answers.
                const answered = vi.fn();
                void overtaken.then(answered);
                // The rebuild overtakes the activation while its held step is in flight.
                await vi.waitFor(() => expect(heldStep).toHaveBeenCalledOnce());
                const rebuild = resetExternalPluginRuntimeForGraphRebuild();
                if (cell.at === 'load fails') {
                    heldLoad.reject(new Error('load refused'));
                } else if (cell.at === 'load succeeds') {
                    heldLoad.resolve(pluginInstance());
                } else if (cell.at === 'carry accepted') {
                    heldRestore.resolve();
                } else {
                    heldRestore.reject(new Error('carry rejected'));
                }
                // The overtaken activation answers superseded before the rebuild's unload starts, whatever the unload does.
                await expect(overtaken).resolves.toMatchObject(answerOf(cell));
                const rebuildEnd = await rebuild.then(
                    () => 'clears',
                    () => 'rejects'
                );
                expect(rebuildEnd).toBe(cell.unload);
                expect(mocks.unloadPlugin).toHaveBeenCalledOnce();
                expect(answered).toHaveBeenCalledOnce();
                expect(answered.mock.invocationCallOrder[0]).toBeLessThan(
                    mocks.unloadPlugin.mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY
                );
                mocks.loadPlugin.mockClear();
                mocks.setPluginState.mockClear();
            }

            it.each(overtakenCells.map((cell) => [cell.input, cell.at, cell.unload, cell] as const))(
                'settles the next activation by the newest user state (%s, %s, unload %s)',
                async (_input, _at, _unload, cell) => {
                    await overtakeActivation(cell);

                    await expect(activate(chunkOf(cell))).resolves.toEqual({ status: 'active' });

                    expect(mocks.loadPlugin).toHaveBeenCalledTimes(cell.loads);
                    expect(mocks.setPluginState.mock.calls).toEqual(cell.restores.map((bytes) => [INSTANCE_ID, bytes]));
                    expect(hostState.get(INSTANCE_ID)).toEqual(cell.holds);
                    expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
                        status: 'active',
                    });
                    expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
                    expect(preservationReason(INSTANCE_ID)).toBeNull();
                    expect(warnings()).toHaveLength(cell.notices);
                }
            );

            // A published instance whose chunk restore a rebuild stopped before it was issued: the rebuild
            // began as the rejected carry's notice went out, a different overtaking point from the held-step rows.
            it('retries the chunk of a published instance whose restore the rebuild stopped before it was issued', async () => {
                installHostDouble();
                await activateAndEdit(SAVED_CHUNK);
                await unloadPluginCarryingLiveState(INSTANCE_ID);
                const heldCarriedRestore = Promise.withResolvers<void>();
                mocks.setPluginState.mockReturnValueOnce(heldCarriedRestore.promise);
                // Release the held restore however the case ends, so it cannot leak into later cases.
                onTestFinished(() => heldCarriedRestore.resolve());
                mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));
                let rebuild: Promise<void> | undefined;
                mocks.notifyUser.mockImplementationOnce(() => {
                    rebuild = resetExternalPluginRuntimeForGraphRebuild();
                });

                const overtaken = activate(SAVED_CHUNK);
                await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
                heldCarriedRestore.reject(new Error('carried bytes rejected'));
                await expect(overtaken).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
                await expect(rebuild).rejects.toThrow('bridge down');
                expect(hostState.get(INSTANCE_ID)).toBeUndefined();
                mocks.loadPlugin.mockClear();
                mocks.setPluginState.mockClear();

                await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

                expect(mocks.loadPlugin).not.toHaveBeenCalled();
                expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
                expect(hostState.get(INSTANCE_ID)).toEqual(SAVED_BYTES);
            });

            it('restores the chunk on the next activation after a session retirement whose unload rejects', async () => {
                const load = Promise.withResolvers<PluginInstance>();
                mocks.loadPlugin.mockReturnValueOnce(load.promise);
                mocks.unloadPlugin.mockRejectedValueOnce(new Error('bridge down'));

                const superseded = activate(SAVED_CHUNK);
                const retirement = await beginProjectSessionPluginRetirement();
                const retiring = retirement.retire();
                load.resolve(pluginInstance());
                await expect(superseded).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
                await expect(retiring).rejects.toThrow('bridge down');
                retirement.reopen();

                await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

                expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
                expect(preservationReason(INSTANCE_ID)).toBeNull();
            });

            // The overtaken load answers superseded and keeps its task, so only the slot tells the user it failed.
            describe('a load the rebuild overtook, which then fails', () => {
                async function overtakeFailingLoad(unload: 'clears' | 'rejects'): Promise<string[]> {
                    const calls: string[] = [];
                    const load = Promise.withResolvers<PluginInstance>();
                    mocks.loadPlugin.mockReturnValueOnce(load.promise);
                    mocks.unloadPlugin.mockImplementationOnce((instanceId) => {
                        calls.push('unload');
                        if (unload === 'rejects') {
                            return Promise.reject(new Error('bridge down'));
                        }
                        return Promise.resolve({
                            unloadedInstanceIds: instanceId === undefined ? [...loadedExternalInstances] : [instanceId],
                            errors: [],
                            reports: [],
                        });
                    });

                    const overtaken = activate(undefined);
                    const rebuild = resetExternalPluginRuntimeForGraphRebuild();
                    load.reject(new Error('load refused'));
                    await expect(overtaken).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
                    calls.push('answer');
                    await Promise.allSettled([rebuild]);
                    return calls;
                }

                it('shows the load failure on the slot when the rebuild unload rejects', async () => {
                    const calls = await overtakeFailingLoad('rejects');

                    expect(calls).toEqual(['answer', 'unload']);
                    expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toMatchObject({
                        status: 'error',
                        message: expect.stringContaining('load refused'),
                    });
                });

                it('leaves the slot to the generation clear when the rebuild unload succeeds', async () => {
                    const calls = await overtakeFailingLoad('clears');

                    expect(calls).toEqual(['answer', 'unload']);
                    expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toBeUndefined();
                });
            });

            // A rejected load the rebuild overtook is as unreadable as an accepted one: the host may report defaults.
            it('restores the saved chunk after a load the rebuild overtook rejects', async () => {
                const load = Promise.withResolvers<PluginInstance>();
                mocks.loadPlugin.mockReturnValueOnce(load.promise);
                mocks.getPluginState.mockResolvedValue(LIVE_BYTES);

                const superseded = activate(SAVED_CHUNK);
                const rebuild = resetExternalPluginRuntimeForGraphRebuild();
                load.reject(new Error('load refused'));
                await expect(superseded).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
                await rebuild;
                expect(mocks.notifyUser).not.toHaveBeenCalled();

                await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

                expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
            });
        });

        // The rebuild fence waits on this activation, and a restore issued behind the fence waits on the fence.
        it('settles a rebuild that began between a rejected carry and the project chunk restore', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            // Only the rebuild's own read is observed below.
            mocks.getPluginState.mockClear();
            const heldCarriedRestore = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(heldCarriedRestore.promise);
            // Release the held restore however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldCarriedRestore.resolve());
            let rebuild: Promise<void> | undefined;
            // The rejection's user notice is the last step before the activation goes on to the project chunk.
            mocks.notifyUser.mockImplementationOnce(() => {
                rebuild = resetExternalPluginRuntimeForGraphRebuild();
            });
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

            const activation = activate(SAVED_CHUNK);
            try {
                await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
                heldCarriedRestore.reject(new Error('carried bytes rejected'));
                await vi.waitFor(() => expect(rebuild).toBeDefined());
                // The rebuild must end before the fence's own deadline could release it.
                const winner = await Promise.race([
                    rebuild?.then(() => 'rebuild'),
                    vi.advanceTimersByTimeAsync(LIFECYCLE_SETTLEMENT_DEADLINE_MS - 1).then(() => 'deadline'),
                ]);

                expect(winner).toBe('rebuild');
                expect(mocks.setPluginState).toHaveBeenCalledOnce();
                // The overtaken activation's task stays, so the rebuild's read preserved the stored chunk
                // without asking the plugin, whose state may be its defaults.
                expect(mocks.getPluginState).not.toHaveBeenCalled();
                expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]?.message).toBeUndefined();
            } finally {
                // A rebuild still held at the deadline must end however the case does.
                await vi.advanceTimersByTimeAsync(LIFECYCLE_SETTLEMENT_DEADLINE_MS);
                await rebuild;
            }
            await expect(activation).resolves.toMatchObject({ reason: expect.stringContaining('superseded') });
        });

        it('keeps the carry for the next activation when a rebuild supersedes the one consuming it', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            const load = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(load.promise);

            const superseded = activate(SAVED_CHUNK);
            const repair = resetExternalPluginRuntimeForGraphRebuild();
            load.resolve(pluginInstance());
            await expect(superseded).resolves.toMatchObject({ status: 'failed' });
            await repair;
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
        });

        it('keeps the carry for the next activation when a rebuild lands while the carried restore is pending', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            const heldRestore = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
            // Release the held restore however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldRestore.resolve());

            const superseded = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
            // The epoch bump lands now; the repair waits for the admitted activation.
            const repair = resetExternalPluginRuntimeForGraphRebuild();
            heldRestore.resolve();

            await expect(superseded).resolves.toMatchObject({
                status: 'failed',
                stage: 'restore',
                reason: expect.stringContaining('superseded'),
            });
            await repair;
            mocks.setPluginState.mockClear();
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
        });

        it('leaves the carry to a newer activation when the forgotten one rejects it', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            const heldRestore = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
            // Release the held restore however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldRestore.resolve());

            const forgotten = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
            forgetRetiredPluginInstances([INSTANCE_ID]);
            // The newer load queues behind the forgotten activation's restore on the instance's lifecycle.
            const newer = activate(SAVED_CHUNK);
            heldRestore.reject(new Error(`unknown plugin instance ${INSTANCE_ID}`));

            await expect(forgotten).resolves.toMatchObject({
                status: 'failed',
                stage: 'restore',
                reason: expect.stringContaining('superseded'),
            });
            await expect(newer).resolves.toEqual({ status: 'active' });
            expect(mocks.setPluginState.mock.calls).toEqual([
                [INSTANCE_ID, LIVE_BYTES],
                [INSTANCE_ID, LIVE_BYTES],
            ]);
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
        });

        it('carries only the instances the unload destroyed when another fails', async () => {
            await activateBothAndEdit();
            mocks.unloadPlugin.mockResolvedValueOnce({
                unloadedInstanceIds: [INSTANCE_ID],
                errors: [`${OTHER_INSTANCE_ID} busy`],
                reports: [],
            });

            await expect(resetExternalPluginRuntimeForGraphRebuild()).rejects.toThrow('busy');
            expect(loadedExternalInstances.has(OTHER_INSTANCE_ID)).toBe(true);
            // The survivor is destroyed later by a non-carrying teardown.
            await unloadPlugin(OTHER_INSTANCE_ID);

            expect(await reactivateBoth()).toEqual([
                [INSTANCE_ID, LIVE_BYTES],
                [OTHER_INSTANCE_ID, SAVED_BYTES],
            ]);
        });
    });

    describe('engine retire', () => {
        it('restores the live bytes when the read is committed for a retired instance', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
        });

        it('carries nothing for an instance the retire did not destroy', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            reading.commit([]);
            await unloadPlugin(INSTANCE_ID);
            await activate(SAVED_CHUNK);

            expect(carriedExternalPluginStates.size).toBe(0);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('warns and falls back to the project chunk when the read never settles', async () => {
            await activateAndEdit(SAVED_CHUNK);
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const lateRead = Promise.withResolvers<Uint8Array>();
            mocks.getPluginState.mockReturnValueOnce(lateRead.promise);

            const pendingReading = readExternalPluginStatesBeforeEngineRetire();
            await vi.advanceTimersByTimeAsync(5_000);
            const reading = await pendingReading;
            vi.useRealTimers();
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);
            // The read's answer, arriving after the deadline, must carry nothing.
            lateRead.resolve(LIVE_BYTES);
            await activate(SAVED_CHUNK);

            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('releases the lifecycle turn at the deadline so a later rebuild can proceed', async () => {
            await activateAndEdit(SAVED_CHUNK);
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const hungRead = Promise.withResolvers<Uint8Array>();
            mocks.getPluginState.mockReturnValueOnce(hungRead.promise);
            // Answer at last once the case is over, so a wedged turn cannot leak into later cases.
            onTestFinished(() => hungRead.resolve(LIVE_BYTES));

            const pendingReading = readExternalPluginStatesBeforeEngineRetire();
            await vi.advanceTimersByTimeAsync(5_000);
            await pendingReading;
            let repaired = false;
            void resetExternalPluginRuntimeForGraphRebuild().then(() => {
                repaired = true;
                return repaired;
            });
            await vi.advanceTimersByTimeAsync(5_000);

            expect(repaired).toBe(true);
        });

        it("reads only after the instance's current lifecycle turn settles", async () => {
            await activateAndEdit(SAVED_CHUNK);
            const heldRestore = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
            // Release the held turn however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldRestore.resolve());
            const restore = restorePluginState(INSTANCE_ID, SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());

            const pendingReading = readExternalPluginStatesBeforeEngineRetire();
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(mocks.getPluginState).not.toHaveBeenCalled();

            heldRestore.resolve();
            await restore;
            await pendingReading;
            expect(mocks.getPluginState).toHaveBeenCalledOnce();
        });

        it('reads nothing for an instance whose activation is still pending', async () => {
            const load = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(load.promise);
            const activation = activate(SAVED_CHUNK);

            const pendingReading = readExternalPluginStatesBeforeEngineRetire();
            load.resolve(pluginInstance());
            const reading = await pendingReading;
            reading.commit([INSTANCE_ID]);
            await activation;

            expect(mocks.getPluginState).not.toHaveBeenCalled();
            expect(carriedExternalPluginStates.size).toBe(0);
            expect(warnings()).toEqual([]);
        });

        it('carries only the instances the retire reports destroyed', async () => {
            await activateBothAndEdit();

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);
            // The survivor is destroyed later by a non-carrying teardown.
            await unloadPlugin(OTHER_INSTANCE_ID);

            expect(await reactivateBoth()).toEqual([
                [INSTANCE_ID, LIVE_BYTES],
                [OTHER_INSTANCE_ID, SAVED_BYTES],
            ]);
        });

        it('discards a commit that lands after a project replacement dropped the carries', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            await unloadPlugin();
            reading.commit([INSTANCE_ID]);

            expect(carriedExternalPluginStates.size).toBe(0);
            await activate(SAVED_CHUNK);
            expect(warnings()).toEqual([]);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });
    });

    describe('engine retire racing the same instance id', () => {
        it('keeps the newer carry a removal wrote after the retire read', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            mocks.getPluginState.mockResolvedValue(NEWER_LIVE_BYTES);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, NEWER_LIVE_BYTES]]);
            expect(warnings()).toEqual([]);
        });

        it('plants no carry on the instance a reactivation brought back', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
            reading.commit([INSTANCE_ID]);

            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            // A later plain unload restores the project chunk, not the stale read.
            await unloadPlugin(INSTANCE_ID);
            mocks.setPluginState.mockClear();
            await activate(SAVED_CHUNK);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('plants no carry on an instance a plain unload and carry-less reactivation brought back', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            await unloadPlugin(INSTANCE_ID);
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
            reading.commit([INSTANCE_ID]);

            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            // A later plain unload restores the project chunk, not the stale read.
            await unloadPlugin(INSTANCE_ID);
            mocks.setPluginState.mockClear();
            await activate(SAVED_CHUNK);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('plants no carry on an instance the incoming project reactivated back to the stamped slot', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const stamp = carriedExternalPluginStateFence.slotVersion(INSTANCE_ID);
            expect(stamp).toBeGreaterThan(0);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            // The project replacement drops the carries and their slot versions.
            await unloadPlugin();
            expect(carriedExternalPluginStateFence.slotVersion(INSTANCE_ID)).toBe(0);
            // The incoming project brings the same persisted instance id back;
            // each activation advances the slot by one, so the slot climbs back
            // to the stamp and only the generation fence still tells them apart.
            for (let activation = 1; activation <= stamp; activation += 1) {
                if (activation > 1) {
                    await unloadPlugin(INSTANCE_ID);
                }
                await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
            }
            expect(carriedExternalPluginStateFence.slotVersion(INSTANCE_ID)).toBe(stamp);
            reading.commit([INSTANCE_ID]);

            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            expect(warnings()).toEqual([]);
            // A later plain unload restores the incoming project's chunk, not the stale read.
            await unloadPlugin(INSTANCE_ID);
            mocks.setPluginState.mockClear();
            await activate(SAVED_CHUNK);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('warns by plugin name when the retire destroys an instance activated with a carry after its read batch', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(true);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            // Undo of the removal restores the carry, which the settled activation consumes.
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);

            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
        });

        it('warns by plugin name when the retire destroys an instance unloaded and reactivated after its read', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const reading = await readExternalPluginStatesBeforeEngineRetire();
            await unloadPlugin(INSTANCE_ID);
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);

            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
        });

        it('does not warn for a retired instance activated after its read batch whose restore failed', async () => {
            const reading = await readExternalPluginStatesBeforeEngineRetire();
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
            await expect(activate(SAVED_CHUNK)).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(true);
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);

            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            expect(warnings()).toEqual([]);
        });

        it('does not revive a carry the plugin rejected', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            const load = Promise.withResolvers<PluginInstance>();
            mocks.loadPlugin.mockReturnValueOnce(load.promise);
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));

            const reactivation = activate(SAVED_CHUNK);
            const pendingReading = readExternalPluginStatesBeforeEngineRetire();
            load.resolve(pluginInstance());
            await expect(reactivation).resolves.toEqual({ status: 'active' });
            const reading = await pendingReading;
            reading.commit([INSTANCE_ID]);
            forgetRetiredPluginInstances([INSTANCE_ID]);

            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
            mocks.setPluginState.mockClear();
            await activate(SAVED_CHUNK);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
            // The rejection, then the retire destroying what the instance held after the fallback, unread.
            expect(warnings()).toEqual([
                expect.stringMatching(new RegExp(`^Unsaved edits in ${PLUGIN_NAME} could not be restored`)),
                expect.stringMatching(
                    new RegExp(`^Unsaved edits in ${PLUGIN_NAME} could not be read before unloading`)
                ),
            ]);
        });
    });

    describe('reactivation', () => {
        it('warns and restores the project chunk when the plugin rejects the carried bytes', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));

            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

            expect(mocks.setPluginState.mock.calls).toEqual([
                [INSTANCE_ID, LIVE_BYTES],
                [INSTANCE_ID, SAVED_BYTES],
            ]);
            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
            expect(carriedExternalPluginStates.size).toBe(0);
        });

        it('keeps the carry for the next activation when the instance is forgotten while the carried restore is pending', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            const heldRestore = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
            // Release the held restore however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldRestore.resolve());

            const superseded = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
            // An engine retire forgets the instance without bumping the activation epoch.
            forgetRetiredPluginInstances([INSTANCE_ID]);
            heldRestore.resolve();

            await expect(superseded).resolves.toMatchObject({
                status: 'failed',
                stage: 'restore',
                reason: expect.stringContaining('superseded'),
            });
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(true);
            mocks.setPluginState.mockClear();
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
        });

        it('restores the live bytes after a second removal lands while the carried restore is pending', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            const heldRestore = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
            // Release the held restore however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldRestore.resolve());

            const reactivation = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.setPluginState).toHaveBeenCalledOnce());
            const secondRemoval = unloadPluginCarryingLiveState(INSTANCE_ID);
            heldRestore.resolve();
            await reactivation;
            await secondRemoval;
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(false);
            mocks.setPluginState.mockClear();
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
            expect(warnings()).toEqual([]);
        });

        it('reloads with the live bytes when activated while the removal unload is still pending', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const heldUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(heldUnload.promise);
            // Release the held unload however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] }));

            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledWith(INSTANCE_ID));
            const reactivation = activate(SAVED_CHUNK);
            heldUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
            await removal;

            await expect(reactivation).resolves.toEqual({ status: 'active' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(mocks.loadPlugin).toHaveBeenCalledTimes(2);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
        });

        it('keeps the instance loaded without a second load when activated while the removal unload rejects', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const heldUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(heldUnload.promise);
            // Settle the held unload however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldUnload.reject(new Error('bridge down')));

            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledWith(INSTANCE_ID));
            const reactivation = activate(SAVED_CHUNK);
            heldUnload.reject(new Error('bridge down'));
            await expect(removal).rejects.toThrow('bridge down');

            await expect(reactivation).resolves.toEqual({ status: 'active' });
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(mocks.loadPlugin).toHaveBeenCalledOnce();
            expect(mocks.setPluginState).not.toHaveBeenCalled();
        });

        it('fails the activation without loading when the pending removal unload never answers', async () => {
            await activateAndEdit(SAVED_CHUNK);
            const heldUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(heldUnload.promise);
            // Release the held unload however the case ends, so it cannot leak into later cases.
            onTestFinished(() => heldUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] }));

            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledWith(INSTANCE_ID));
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const reactivation = activateExternalPlugin({
                pluginId: PLUGIN_ID,
                pluginName: 'Poly Synth',
                instanceId: INSTANCE_ID,
                stateChunk: SAVED_CHUNK,
            });
            await vi.advanceTimersByTimeAsync(15_000);

            const reason = 'Poly Synth is still unloading and did not finish; it was not reactivated.';
            await expect(reactivation).resolves.toEqual({ status: 'failed', stage: 'load', reason });
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({
                status: 'error',
                message: reason,
            });
            expect(mocks.loadPlugin).toHaveBeenCalledOnce();
            vi.useRealTimers();
            heldUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
            await removal;
        });

        // Remove lands while the first activation is still loading, so the removal's unload takes the
        // lifecycle turn ahead of that activation's restore; Undo is issued while the unload is pending.
        it('restores the project chunk on a fresh load when Undo follows a removal that overtook the restore', async () => {
            const heldRestore = Promise.withResolvers<void>();
            mocks.setPluginState.mockReturnValueOnce(heldRestore.promise);
            const heldUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
            mocks.unloadPlugin.mockReturnValueOnce(heldUnload.promise);
            // Settle both held calls however the case ends, so they cannot leak into later cases.
            onTestFinished(() => {
                heldUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
                heldRestore.resolve();
            });

            const firstActivation = activate(SAVED_CHUNK);
            const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
            const undo = activate(SAVED_CHUNK);
            await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledWith(INSTANCE_ID));
            heldUnload.resolve({ unloadedInstanceIds: [INSTANCE_ID], errors: [], reports: [] });
            await removal;
            heldRestore.resolve();

            await expect(undo).resolves.toEqual({ status: 'active' });
            await firstActivation;
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            expect(mocks.loadPlugin).toHaveBeenCalledTimes(2);
            expect(mocks.setPluginState.mock.calls).toEqual([
                [INSTANCE_ID, SAVED_BYTES],
                [INSTANCE_ID, SAVED_BYTES],
            ]);
            // The second restore is the Undo's, onto the instance its own fresh load brought back.
            expect(mocks.setPluginState.mock.invocationCallOrder[1]).toBeGreaterThan(
                mocks.loadPlugin.mock.invocationCallOrder[1] ?? Number.POSITIVE_INFINITY
            );
            expect(externalPluginRestoreFailures.has(INSTANCE_ID)).toBe(false);
            expect(externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID]).toEqual({ status: 'active' });
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);
        });

        describe('after a reactivation timed out on an unload that then rejected', () => {
            const TIMEOUT_REASON = `${PLUGIN_NAME} is still unloading and did not finish; it was not reactivated.`;

            function slot() {
                return externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID];
            }

            /**
             * Time a reactivation out on a held removal unload, run `duringWait` while the slot shows
             * the timeout error, then reject the unload so the instance stays loaded.
             */
            async function timeOutThenRejectUnload(duringWait: () => void = () => {}): Promise<void> {
                const heldUnload = Promise.withResolvers<Awaited<ReturnType<typeof unloadPluginRepoSignature>>>();
                mocks.unloadPlugin.mockReturnValueOnce(heldUnload.promise);
                // Settle the held unload however the case ends, so it cannot leak into later cases.
                onTestFinished(() => heldUnload.reject(new Error('bridge down')));

                const removal = unloadPluginCarryingLiveState(INSTANCE_ID);
                await vi.waitFor(() => expect(mocks.unloadPlugin).toHaveBeenCalledWith(INSTANCE_ID));
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                const timedOut = activate(SAVED_CHUNK);
                await vi.advanceTimersByTimeAsync(PENDING_UNLOAD_WAIT_TIMEOUT_MS);
                await expect(timedOut).resolves.toEqual({ status: 'failed', stage: 'load', reason: TIMEOUT_REASON });
                expect(slot()).toEqual({ status: 'error', message: TIMEOUT_REASON });
                vi.useRealTimers();
                duringWait();
                heldUnload.reject(new Error('bridge down'));
                await expect(removal).rejects.toThrow('bridge down');
                expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            }

            it('shows the instance active as soon as the unload rejects, and after it is activated again', async () => {
                await activateAndEdit(SAVED_CHUNK);

                await timeOutThenRejectUnload();

                expect(slot()).toEqual({ status: 'active' });
                await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
                expect(mocks.loadPlugin).toHaveBeenCalledOnce();
                expect(slot()).toEqual({ status: 'active' });
            });

            it('keeps the no-engine note for an instance the engine still has not taken', async () => {
                mocks.loadPlugin.mockResolvedValueOnce({ ...pluginInstance(), engine_plugin_id: null });
                await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active', attachment: 'pending' });
                const noEngineSlot = slot();
                expect(noEngineSlot).toMatchObject({ status: 'active', message: expect.any(String) });

                await timeOutThenRejectUnload();

                expect(slot()).toEqual(noEngineSlot);
            });

            it('drops the no-engine note when the engine took the instance during the wait', async () => {
                mocks.loadPlugin.mockResolvedValueOnce({ ...pluginInstance(), engine_plugin_id: null });
                await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active', attachment: 'pending' });

                await timeOutThenRejectUnload(() => markExternalPluginEngineAttached({ instanceId: INSTANCE_ID }));

                expect(slot()).toEqual({ status: 'active' });
            });

            it('shows the out-of-service message the host raised for the instance', async () => {
                await activateAndEdit(SAVED_CHUNK);
                const message = 'Out of service: it refused to start processing.';
                externalPluginServiceMessages.set(INSTANCE_ID, message);
                onTestFinished(() => {
                    externalPluginServiceMessages.delete(INSTANCE_ID);
                });

                await timeOutThenRejectUnload();

                expect(slot()).toEqual({ status: 'active', message });
            });

            it('shows the restore failure of an instance that rejected its project chunk', async () => {
                mocks.setPluginState.mockRejectedValueOnce(new Error('chunk rejected'));
                await expect(activate(SAVED_CHUNK)).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
                const restoreFailureSlot = slot();
                expect(restoreFailureSlot).toMatchObject({ status: 'error' });

                await timeOutThenRejectUnload();

                expect(slot()).toEqual(restoreFailureSlot);
            });

            it('keeps the status another writer replaced the timeout error with', async () => {
                await activateAndEdit(SAVED_CHUNK);

                await timeOutThenRejectUnload(() => failUnresponsiveExternalPlugins(new Set([INSTANCE_ID]), new Map()));

                expect(slot()).toEqual({ status: 'error', message: pluginUnresponsiveMessage(PLUGIN_NAME) });
            });
        });

        it('leaves no carry once a carried restore settles, so a later plain unload restores the project chunk', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });
            expect(carriedExternalPluginStates.has(INSTANCE_ID)).toBe(false);

            await unloadPlugin(INSTANCE_ID);
            mocks.setPluginState.mockClear();
            await expect(activate(SAVED_CHUNK)).resolves.toEqual({ status: 'active' });

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('drops a carry for a different plugin on the same instance id', async () => {
            await activateAndEdit(SAVED_CHUNK);
            await unloadPluginCarryingLiveState(INSTANCE_ID);

            await activate(SAVED_CHUNK, 'other-plugin');

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
            expect(carriedExternalPluginStates.size).toBe(0);
        });
    });

    describe('project session quiesce', () => {
        it('restores the live bytes, not the project chunk, when the quiesce is cancelled after retirement', async () => {
            await activateAndEdit(SAVED_CHUNK);

            const retirement = await beginProjectSessionPluginRetirement();
            await retirement.retire();
            expect(loadedExternalInstances.size).toBe(0);
            retirement.reopen();
            await activate(SAVED_CHUNK);

            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, LIVE_BYTES]]);
            expect(warnings()).toEqual([]);
        });

        it('keeps a removal carry from before the quiesce when the quiesce is cancelled', async () => {
            await activateBothAndEdit();
            await unloadPluginCarryingLiveState(OTHER_INSTANCE_ID);

            const retirement = await beginProjectSessionPluginRetirement();
            await retirement.retire();
            retirement.reopen();

            expect(await reactivateBoth()).toEqual([
                [INSTANCE_ID, LIVE_BYTES],
                [OTHER_INSTANCE_ID, OTHER_LIVE_BYTES],
            ]);
        });

        it('reads nothing and keeps the removal carry when the quiesce is cancelled before retirement', async () => {
            await activateBothAndEdit();
            await unloadPluginCarryingLiveState(OTHER_INSTANCE_ID);
            mocks.getPluginState.mockClear();

            const retirement = await beginProjectSessionPluginRetirement();
            retirement.reopen();

            expect(mocks.getPluginState).not.toHaveBeenCalled();
            expect(loadedExternalInstances.has(INSTANCE_ID)).toBe(true);
            await activate(SAVED_CHUNK, PLUGIN_ID, OTHER_INSTANCE_ID);
            expect(mocks.setPluginState.mock.calls).toEqual([[OTHER_INSTANCE_ID, OTHER_LIVE_BYTES]]);
            expect(warnings()).toEqual([]);
        });

        it('drops every carry, the removal carries included, when the session is released', async () => {
            await activateBothAndEdit();
            await unloadPluginCarryingLiveState(OTHER_INSTANCE_ID);

            const retirement = await beginProjectSessionPluginRetirement();
            await retirement.retire();
            retirement.release();

            expect(carriedExternalPluginStates.size).toBe(0);
            expect(await reactivateBoth()).toEqual([
                [INSTANCE_ID, SAVED_BYTES],
                [OTHER_INSTANCE_ID, SAVED_BYTES],
            ]);
        });

        it('warns by plugin name about an unreadable instance only when the quiesce is cancelled', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.getPluginState.mockRejectedValueOnce(new Error('control lock timed out'));

            const retirement = await beginProjectSessionPluginRetirement();
            await retirement.retire();
            expect(warnings()).toEqual([]);
            retirement.reopen();
            await activate(SAVED_CHUNK);

            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });

        it('says nothing about an unreadable instance when the session is released', async () => {
            await activateAndEdit(SAVED_CHUNK);
            mocks.getPluginState.mockRejectedValueOnce(new Error('control lock timed out'));

            const retirement = await beginProjectSessionPluginRetirement();
            await retirement.retire();
            retirement.release();
            retirement.reopen();

            expect(warnings()).toEqual([]);
        });

        it('completes the retirement at the read deadline and warns only on cancellation', async () => {
            await activateAndEdit(SAVED_CHUNK);
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const lateRead = Promise.withResolvers<Uint8Array>();
            mocks.getPluginState.mockReturnValueOnce(lateRead.promise);

            const retirement = await beginProjectSessionPluginRetirement();
            const retiring = retirement.retire();
            await vi.advanceTimersByTimeAsync(5_000);
            await retiring;
            vi.useRealTimers();

            expect(mocks.unloadPlugin).toHaveBeenCalledWith(undefined);
            expect(warnings()).toEqual([]);
            lateRead.resolve(LIVE_BYTES);
            retirement.reopen();
            await activate(SAVED_CHUNK);
            expect(warnings()).toEqual([expect.stringContaining(PLUGIN_NAME)]);
            expect(mocks.setPluginState.mock.calls).toEqual([[INSTANCE_ID, SAVED_BYTES]]);
        });
    });
});
