import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { ScannedPluginDummy } from '../../../__tests__/ScannedPluginDummy';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../../stores/externalPluginActivationStore';
import { externalPluginParameterStore } from '../../../stores/externalPluginParameterStore';
import { externalPluginTailStore } from '../../../stores/externalPluginTailStore';
import { defaultPluginScanState, pluginScanStore } from '../../../stores/pluginScanStore';
import {
    acceptedExternalPluginStates,
    failedExternalPluginRestoreChunks,
    locallyEditedExternalInstances,
} from '../acceptedExternalPluginStates';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { clearExternalPluginRestoreFailure } from '../clearExternalPluginRestoreFailure';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { externalPluginActivationTasks, overtakenExternalPluginActivations } from '../externalPluginActivationTasks';
import { externalPluginRemoteStateMessages } from '../externalPluginRemoteStateMessages';
import { externalPluginRestoreFailures } from '../externalPluginRestoreFailures';
import { externalPluginServiceMessages } from '../externalPluginServiceMessages';
import { externalPluginStateCaptureAuthority } from '../externalPluginStateCaptureAuthority';
import { forgetPluginInstance } from '../forgetPluginInstance';
import { hasUnresolvedExternalPluginRestoreFailure } from '../hasUnresolvedExternalPluginRestoreFailure';
import { loadedExternalInstances } from '../loadedExternalInstances';
import { readPluginState } from '../readPluginState';
import { resetExternalPluginRuntimeForGraphRebuild } from '../resetExternalPluginRuntimeForGraphRebuild';
import { LIFECYCLE_SETTLEMENT_DEADLINE_MS, pluginLifecycleScheduler } from '../serializePluginLifecycle';
import { settleOvertakenActivation } from '../settleOvertakenActivation';
import { unloadPlugin } from '../unloadPlugin';

import type { PluginLatencyChange } from '../../../repositories/pluginBridge/types';
import type { unloadPlugin as unloadPluginRepoSignature } from '../../../repositories/pluginBridge/unloadPlugin';

// Integration across the real load + restore use cases (and serializePluginLifecycle)
// down to the IPC repository boundary, which is mocked. Proves that repeated
// activation — exactly what each ensureTrackStrips rebuild does per external device —
// issues load/restore IPC only once per graph generation, and that the native
// latency push reaches the right instance's sink (PH-4).
const mocks = vi.hoisted(() => ({
    loadPluginRepo: vi.fn<(pluginId: string, instanceId: string) => Promise<unknown>>(),
    setPluginStateRepo: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    unloadPluginRepo: vi.fn<typeof unloadPluginRepoSignature>(),
    subscribe: vi.fn<(handler: (change: PluginLatencyChange) => void) => Promise<() => void>>(),
    warn: vi.fn(),
}));

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: mocks.loadPluginRepo }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: mocks.setPluginStateRepo }));
vi.mock('../../../repositories/pluginBridge/unloadPlugin', () => ({ unloadPlugin: mocks.unloadPluginRepo }));
vi.mock('../../../repositories/pluginBridge/onPluginLatencyChanged', () => ({
    onPluginLatencyChanged: mocks.subscribe,
}));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

/**
 * The handler the single live subscription installed. Captured rather than
 * re-created per test because `watchExternalPluginLatency` keeps one
 * process-wide subscription — the same property the last test asserts.
 */
let nativeLatencyHandler: ((change: PluginLatencyChange) => void) | undefined;

/** Total subscriptions across this file. Not a vi.fn count, so clearAllMocks
 * cannot hide a second subscription from the final assertion. */
let subscribeCount = 0;

mocks.subscribe.mockImplementation((handler) => {
    nativeLatencyHandler = handler;
    subscribeCount += 1;
    return Promise.resolve(() => {});
});

/** Play back a `plugin-latency-changed` push from the native host. */
function emitLatencyChange(change: PluginLatencyChange): void {
    if (!nativeLatencyHandler) {
        throw new Error('no native latency subscription is live');
    }
    nativeLatencyHandler(change);
}

// base64 'c2F2ZWQ=' decodes to the bytes of "saved".
const SAVED_CHUNK = 'c2F2ZWQ=';
const SAVED_BYTES = new Uint8Array([115, 97, 118, 101, 100]);

describe('activateExternalPlugin', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLoadedExternalPlugins();
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        mocks.loadPluginRepo.mockResolvedValue({ instance_id: 'inst-1', parameters: [] });
        mocks.setPluginStateRepo.mockResolvedValue(undefined);
        mocks.unloadPluginRepo.mockResolvedValue({ unloadedInstanceIds: [], errors: [], reports: [] });
    });

    it('loads and restores exactly once across repeated activations (repeated ensureTrackStrips)', async () => {
        await Promise.all([
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            }),
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            }),
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            }),
        ]);

        await vi.waitFor(() => expect(mocks.setPluginStateRepo).toHaveBeenCalledTimes(1));

        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1);
        expect(mocks.loadPluginRepo).toHaveBeenCalledWith('p', 'inst-1');
        expect(mocks.setPluginStateRepo).toHaveBeenCalledTimes(1);
        expect(mocks.setPluginStateRepo).toHaveBeenCalledWith('inst-1', SAVED_BYTES);
        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({ status: 'active' });
    });

    it('publishes the adopted runtime without restoring the saved chunk over its live state', async () => {
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-1',
            disposition: 'adopted',
            engine_plugin_id: 19,
            parameters: [
                {
                    id: 31,
                    name: 'Drive',
                    value: -7.5,
                    default_value: -12,
                    min_value: -30,
                    max_value: 12,
                    unit: 'dB',
                    is_automatable: true,
                    display_text: '-7.5 dB',
                    step_count: 0,
                    is_list: false,
                    is_read_only: false,
                },
            ],
            latency_ms: 7,
            tail_samples: 120,
            tail_sequence: 2,
        });
        const onLatencyMs = vi.fn();
        await expect(
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1', stateChunk: SAVED_CHUNK, onLatencyMs })
        ).resolves.toEqual({ status: 'active' });
        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({ status: 'active' });
        expect(externalPluginParameterStore.value?.byInstanceId['inst-1']).toEqual({
            engineAttached: true,
            parameters: [
                {
                    id: 31,
                    name: 'Drive',
                    value: -7.5,
                    defaultValue: -12,
                    minValue: -30,
                    maxValue: 12,
                    unit: 'dB',
                    isAutomatable: true,
                    displayText: '-7.5 dB',
                    stepCount: 0,
                    isList: false,
                    isReadOnly: false,
                },
            ],
        });
        expect(externalPluginTailStore.value?.tailSamplesByInstanceId['inst-1']).toBe(120);
        expect(onLatencyMs).toHaveBeenCalledWith(7);
        expect(mocks.setPluginStateRepo).not.toHaveBeenCalled();
    });

    it('refuses to dispatch an activation whose project or device changed while the rebuild held it', async () => {
        const rebuild = pluginLifecycleScheduler.beginRebuild();
        onTestFinished(() => rebuild.end());
        let current = true;
        const reloadIdentity = { projectId: 'project', deviceId: 'device', isCurrent: () => current };
        const activation = activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1', reloadIdentity });
        current = false;
        rebuild.end();

        await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'attach' });
        expect(mocks.loadPluginRepo).not.toHaveBeenCalled();
        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toBeUndefined();
    });

    it('completes a held adoption of a moved plugin loaded under its new row id', async () => {
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [ScannedPluginDummy.create({ id: 'path-new' })],
        });
        onTestFinished(() => pluginScanStore.set(defaultPluginScanState));
        const nativeLoad = Promise.withResolvers<unknown>();
        onTestFinished(() => nativeLoad.resolve({}));
        mocks.loadPluginRepo.mockReturnValueOnce(nativeLoad.promise);
        const input = {
            pluginId: 'path-old',
            portableId: 'clap:com.vendor.reverb',
            instanceId: 'inst-1',
            reloadIdentity: { projectId: 'project', deviceId: 'device', isCurrent: () => true },
            stateChunk: SAVED_CHUNK,
        };
        const activation = activateExternalPlugin(input);
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledOnce());

        mocks.unloadPluginRepo.mockRejectedValueOnce(new Error('rebuild unload refused'));
        const rebuild = expect(resetExternalPluginRuntimeForGraphRebuild()).rejects.toThrow(/rebuild unload refused/u);
        nativeLoad.resolve({
            instance_id: 'inst-1',
            plugin_id: 'path-new',
            disposition: 'adopted',
            engine_plugin_id: 19,
            parameters: [],
        });
        await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'attach' });
        await rebuild;

        await expect(activateExternalPlugin(input)).resolves.toEqual({ status: 'active' });
    });

    it('refuses a held adoption after a rebuild leaves it behind and the saved chunk changes', async () => {
        const nativeLoad = Promise.withResolvers<unknown>();
        onTestFinished(() => nativeLoad.resolve({}));
        mocks.loadPluginRepo.mockReturnValueOnce(nativeLoad.promise);
        const outgoingLatencyMs = vi.fn<(latencyMs: number) => void>();
        const reloadIdentity = { projectId: 'project', deviceId: 'device', isCurrent: () => true };
        const activation = activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            reloadIdentity,
            stateChunk: SAVED_CHUNK,
            onLatencyMs: outgoingLatencyMs,
        });
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledOnce());

        mocks.unloadPluginRepo.mockRejectedValueOnce(new Error('rebuild unload refused'));
        const rebuild = expect(resetExternalPluginRuntimeForGraphRebuild()).rejects.toThrow(/rebuild unload refused/u);
        const publishedStores: string[] = [];
        onTestFinished(
            externalPluginActivationStore.subscribe((state) => {
                if (state?.byInstanceId['inst-1']?.status === 'active') {
                    publishedStores.push('active slot');
                }
            })
        );
        onTestFinished(
            externalPluginParameterStore.subscribe((state) => {
                if (state?.byInstanceId['inst-1'] !== undefined) {
                    publishedStores.push('parameter snapshot');
                }
            })
        );
        onTestFinished(
            externalPluginTailStore.subscribe((state) => {
                if (state?.tailSamplesByInstanceId['inst-1'] !== undefined) {
                    publishedStores.push('tail snapshot');
                }
            })
        );
        nativeLoad.resolve({
            instance_id: 'inst-1',
            plugin_id: 'p',
            disposition: 'adopted',
            engine_plugin_id: 19,
            parameters: [
                {
                    id: 57,
                    name: 'Resonance',
                    value: 0.82,
                    default_value: 0.25,
                    min_value: 0,
                    max_value: 1,
                    unit: null,
                    is_automatable: true,
                    display_text: '82%',
                    step_count: 0,
                    is_list: false,
                    is_read_only: false,
                },
            ],
            tail_samples: 2400,
            tail_sequence: 17,
            latency_ms: 19.75,
        });
        await expect(activation).resolves.toMatchObject({ status: 'failed', stage: 'attach' });
        await rebuild;

        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                reloadIdentity,
                stateChunk: 'bmV3',
            })
        ).resolves.toMatchObject({ status: 'failed', stage: 'load' });
        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toMatchObject({ status: 'error' });
        expect({ publishedStores, latencyReports: outgoingLatencyMs.mock.calls }).toEqual({
            publishedStores: [],
            latencyReports: [],
        });
        expect(mocks.setPluginStateRepo).not.toHaveBeenCalled();
    });

    it('keeps an out-of-service message the host published while the load was in flight', async () => {
        const message = 'Out of service: it refused to start processing.';
        mocks.loadPluginRepo.mockImplementation(() => {
            // The watcher published this once, between the host's answer and the
            // activation writing its slot.
            externalPluginServiceMessages.set('inst-1', message);
            return Promise.resolve({ instance_id: 'inst-1', parameters: [] });
        });

        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });

        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({ status: 'active', message });
    });

    it('marks the instance live synchronously so a same-tick second call is skipped', async () => {
        const first = activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });

        // The guard is set synchronously, so an immediate second call is skipped
        // before the first even reaches the (async) load IPC.
        expect(loadedExternalInstances.has('inst-1')).toBe(true);
        const second = activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });
        await Promise.all([first, second]);

        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1));
        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1);
    });

    it('re-activates after the graph is torn down (clearLoadedExternalPlugins)', async () => {
        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            stateChunk: SAVED_CHUNK,
        });
        await vi.waitFor(() => expect(mocks.setPluginStateRepo).toHaveBeenCalledTimes(1));

        clearLoadedExternalPlugins();
        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            stateChunk: SAVED_CHUNK,
        });

        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(2));
    });

    it('drops the guard and retries when instantiation fails', async () => {
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('boom'));

        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });
        await vi.waitFor(() => expect(loadedExternalInstances.has('inst-1')).toBe(false));

        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(2));
        expect(loadedExternalInstances.has('inst-1')).toBe(true);
    });

    // Regression (F14): loading with no engine running returns success with a
    // null engine id, and that used to reach the app as an ordinary active
    // plugin — one that silently processes nothing.
    //
    // It is a pending attachment, not a failure: the engine starts on the first
    // graph batch and takes the instance over there. Reporting it as failed made
    // the committed action that loaded the plugin raise, on the ordinary order a
    // project opens in.
    it('reports a pending attachment when the plugin loaded with no engine running', async () => {
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-1',
            parameters: [],
            latency_samples: 0,
            latency_ms: 0,
            engine_plugin_id: null,
        });

        const activation = activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
        });

        await expect(activation).resolves.toEqual({ status: 'active', attachment: 'pending' });
        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({
            status: 'active',
            message: 'Loaded without a running native engine — this plugin processes no audio yet.',
        });
        // The instance stays live so the legitimate load-before-engine-start
        // flow is not retried into a duplicate load.
        expect(loadedExternalInstances.has('inst-1')).toBe(true);
        expect(mocks.warn).toHaveBeenCalledTimes(1);
    });

    it('retains the pending attachment across repeat activations and reloads only on a graph rebuild', async () => {
        mocks.loadPluginRepo
            .mockResolvedValueOnce({
                instance_id: 'inst-1',
                parameters: [],
                latency_samples: 0,
                latency_ms: 0,
                engine_plugin_id: null,
            })
            .mockResolvedValueOnce({
                instance_id: 'inst-1',
                parameters: [],
                latency_samples: 0,
                latency_ms: 0,
                engine_plugin_id: 1000,
            });
        mocks.unloadPluginRepo.mockResolvedValueOnce({ unloadedInstanceIds: ['inst-1'], errors: [], reports: [] });

        await expect(activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' })).resolves.toEqual({
            status: 'active',
            attachment: 'pending',
        });
        await expect(activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' })).resolves.toEqual({
            status: 'active',
            attachment: 'pending',
        });
        expect(mocks.loadPluginRepo).toHaveBeenCalledOnce();

        await resetExternalPluginRuntimeForGraphRebuild();

        await expect(activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' })).resolves.toEqual({
            status: 'active',
        });
        expect(mocks.loadPluginRepo).toHaveBeenNthCalledWith(1, 'p', 'inst-1');
        expect(mocks.loadPluginRepo).toHaveBeenNthCalledWith(2, 'p', 'inst-1');
        expect(mocks.unloadPluginRepo).toHaveBeenCalledWith(undefined);
    });

    it('leaves the activation entry unqualified when the plugin is engine-attached', async () => {
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-1',
            parameters: [],
            latency_samples: 0,
            latency_ms: 0,
            engine_plugin_id: 1000,
        });

        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });

        await vi.waitFor(() =>
            expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({ status: 'active' })
        );
        expect(mocks.warn).not.toHaveBeenCalled();
    });

    it('publishes an error state when native activation fails', async () => {
        // Scanned, so the refused load reports the native reason alone.
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [ScannedPluginDummy.create({ id: 'p' })] });
        onTestFinished(() => pluginScanStore.set(defaultPluginScanState));
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('unsupported plugin format'));

        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });

        await vi.waitFor(() =>
            expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({
                status: 'error',
                message: 'unsupported plugin format',
            })
        );
    });

    // The native load refuses an instance id the renderer would drop by name,
    // before it creates anything. That refusal belongs to its own slot: a
    // sibling device rebuilt in the same generation still loads.
    it('shows a malformed instance id refusal on its own slot while a sibling device still loads', async () => {
        // Scanned, so the refused load reports the native reason alone.
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [ScannedPluginDummy.create({ id: 'p' })] });
        onTestFinished(() => pluginScanStore.set(defaultPluginScanState));
        const malformedInstanceId = 'i'.repeat(257);
        const refusal = 'plugin instance id is longer than 256 characters';
        mocks.loadPluginRepo.mockImplementation((_pluginId, instanceId) => {
            if (instanceId === malformedInstanceId) {
                return Promise.reject(new Error(refusal));
            }
            return Promise.resolve({ instance_id: instanceId, parameters: [], engine_plugin_id: 1000 });
        });

        const [refused, sibling] = await Promise.all([
            activateExternalPlugin({ pluginId: 'p', instanceId: malformedInstanceId }),
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-sibling' }),
        ]);

        expect(refused).toEqual({ status: 'failed', stage: 'load', reason: refusal });
        expect(sibling).toEqual({ status: 'active' });
        expect(externalPluginActivationStore.value?.byInstanceId[malformedInstanceId]).toEqual({
            status: 'error',
            message: refusal,
        });
        expect(externalPluginActivationStore.value?.byInstanceId['inst-sibling']).toEqual({ status: 'active' });
        expect(loadedExternalInstances.has(malformedInstanceId)).toBe(false);
        expect(loadedExternalInstances.has('inst-sibling')).toBe(true);
    });

    it('returns a failure-bearing restore outcome and retries only the unsettled restore', async () => {
        mocks.setPluginStateRepo.mockRejectedValueOnce(new Error('state chunk rejected'));

        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            })
        ).resolves.toEqual({ status: 'failed', stage: 'restore', reason: 'state chunk rejected' });
        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            })
        ).resolves.toEqual({ status: 'active' });

        expect(mocks.loadPluginRepo).toHaveBeenCalledOnce();
        expect(mocks.setPluginStateRepo).toHaveBeenCalledTimes(2);
    });

    it('shows the unresponsive message when the host refuses a restore because the plugin stopped responding', async () => {
        // The shape the desktop bridge rejects with: its own prefix, then the native message.
        mocks.setPluginStateRepo.mockRejectedValueOnce(
            new Error(
                "Error invoking remote method 'set_plugin_state': Error: plugin-unresponsive: Plugin 'Comp' stopped responding inside a call and is no longer processed or controlled"
            )
        );

        await activateExternalPlugin({ pluginId: 'compressor', instanceId: 'inst-1', stateChunk: SAVED_CHUNK });

        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({
            status: 'error',
            message: 'This plugin stopped responding; it is silent until it answers again or is reloaded.',
        });
    });

    it('lets a restore that answers after a rebuild gave up on it write nothing onto the next generation', async () => {
        const lateRestore = Promise.withResolvers<void>();
        // Answer at last however the case ends, so the held turn cannot leak into later cases.
        onTestFinished(() => lateRestore.resolve());
        mocks.setPluginStateRepo.mockReturnValueOnce(lateRestore.promise);
        const abandoned = activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1', stateChunk: SAVED_CHUNK });
        await vi.waitFor(() => expect(mocks.setPluginStateRepo).toHaveBeenCalledOnce());

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const rebuild = resetExternalPluginRuntimeForGraphRebuild();
        await vi.advanceTimersByTimeAsync(LIFECYCLE_SETTLEMENT_DEADLINE_MS);
        vi.useRealTimers();
        await rebuild;

        await expect(
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1', stateChunk: SAVED_CHUNK })
        ).resolves.toEqual({ status: 'active' });
        lateRestore.reject(new Error('state chunk rejected'));
        await abandoned;

        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual({ status: 'active' });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(false);
    });

    it('lets a restore that succeeds after a rebuild gave up on it clear nothing on the next generation', async () => {
        const lateRestore = Promise.withResolvers<void>();
        // Answer at last however the case ends, so the held turn cannot leak into later cases.
        onTestFinished(() => lateRestore.resolve());
        mocks.setPluginStateRepo.mockReturnValueOnce(lateRestore.promise);
        const abandoned = activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1', stateChunk: SAVED_CHUNK });
        await vi.waitFor(() => expect(mocks.setPluginStateRepo).toHaveBeenCalledOnce());

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const rebuild = resetExternalPluginRuntimeForGraphRebuild();
        await vi.advanceTimersByTimeAsync(LIFECYCLE_SETTLEMENT_DEADLINE_MS);
        vi.useRealTimers();
        await rebuild;

        // The next generation's own restore is rejected, so it holds an error
        // status and a restore-failure marker.
        mocks.setPluginStateRepo.mockRejectedValueOnce(new Error('state chunk rejected'));
        await expect(
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1', stateChunk: SAVED_CHUNK })
        ).resolves.toMatchObject({ status: 'failed', stage: 'restore' });
        const statusBeforeLateAnswer = externalPluginActivationStore.value?.byInstanceId['inst-1'];
        expect(statusBeforeLateAnswer).toMatchObject({ status: 'error' });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);

        lateRestore.resolve();
        await abandoned;

        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toEqual(statusBeforeLateAnswer);
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);
    });

    // Issue 3693: a plugin that rejects its saved chunk holds its own defaults,
    // so its runtime state must not reach a save. The marker records exactly
    // that, resolves on the first successful restore, and never resolves on a
    // get-state read.
    it('marks the restore as failed when the plugin rejects its saved state', async () => {
        mocks.setPluginStateRepo.mockRejectedValueOnce(new Error('state chunk rejected'));

        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            })
        ).resolves.toEqual({ status: 'failed', stage: 'restore', reason: 'state chunk rejected' });

        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);
    });

    it('keeps the failure marker through a rejected retry and clears it once a restore succeeds', async () => {
        mocks.setPluginStateRepo
            .mockRejectedValueOnce(new Error('state chunk rejected'))
            .mockRejectedValueOnce(new Error('still rejected'));

        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            stateChunk: SAVED_CHUNK,
        });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);

        // The rebuild retry re-runs the restore and is rejected again.
        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            stateChunk: SAVED_CHUNK,
        });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);

        // The plugin accepts the chunk this time (vendor fixed a version skew).
        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            })
        ).resolves.toEqual({ status: 'active' });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(false);
    });

    it('never marks a restore failure when activation succeeds or no chunk is restored', async () => {
        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            })
        ).resolves.toEqual({ status: 'active' });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(false);

        clearLoadedExternalPlugins();
        await expect(activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-2' })).resolves.toEqual({
            status: 'active',
        });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-2')).toBe(false);
    });

    it('drops the failure marker when the instance is unloaded or the graph is torn down', async () => {
        mocks.setPluginStateRepo.mockRejectedValueOnce(new Error('state chunk rejected'));
        mocks.unloadPluginRepo.mockResolvedValue({ unloadedInstanceIds: ['inst-1'], errors: [], reports: [] });

        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            stateChunk: SAVED_CHUNK,
        });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);

        await unloadPlugin('inst-1');
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(false);

        externalPluginRestoreFailures.add('inst-1');
        clearLoadedExternalPlugins();
        expect(externalPluginRestoreFailures.size).toBe(0);
    });

    it('resolves the marker only through the explicit clear, not through a state read', async () => {
        externalPluginRestoreFailures.add('inst-1');
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);

        // A get-state read over the marked instance must not clear it: the
        // plugin still holds its defaults, so what it reports stays
        // non-authoritative.
        await expect(readPluginState('inst-1')).resolves.toBe('');
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);

        clearExternalPluginRestoreFailure('inst-1');
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(false);
    });

    // Issue 3693 review round 1: a deliberate replacement (explicit
    // setExternalPluginState) clears the marker once the host accepted the
    // pushed chunk. If a later rebuild retry is rejected again, the marker must
    // come back — deleting the retry's re-add lets the next save commit the
    // plugin's defaults over the replacement.
    it('re-marks the restore as failed when a retry is rejected after the marker was cleared', async () => {
        mocks.setPluginStateRepo
            .mockRejectedValueOnce(new Error('state chunk rejected'))
            .mockRejectedValueOnce(new Error('replacement rejected again'));

        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            })
        ).resolves.toEqual({ status: 'failed', stage: 'restore', reason: 'state chunk rejected' });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);

        // The deliberate replacement path cleared the marker after its push to
        // the host succeeded.
        clearExternalPluginRestoreFailure('inst-1');
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(false);

        // A rebuild retry restores the replacement from project truth and the
        // plugin rejects it again.
        await expect(
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                stateChunk: SAVED_CHUNK,
            })
        ).resolves.toEqual({ status: 'failed', stage: 'restore', reason: 'replacement rejected again' });
        expect(hasUnresolvedExternalPluginRestoreFailure('inst-1')).toBe(true);
    });

    it('reports the activation latency in milliseconds to the injected sink', async () => {
        // The host already converted at the plugin's activation rate; the raw
        // sample count on the same DTO must not be what reaches the sink.
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-1',
            parameters: [],
            latency_samples: 256,
            latency_ms: 5.333_333_333_333_333,
        });
        const onLatencyMs = vi.fn<(latencyMs: number) => void>();

        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            onLatencyMs,
        });

        await vi.waitFor(() => expect(onLatencyMs).toHaveBeenCalledWith(5.333_333_333_333_333));
        expect(onLatencyMs).toHaveBeenCalledTimes(1);
    });

    it('passes no rate to the load: the native engine activates on its own clock', async () => {
        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-1' });

        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1));
        expect(mocks.loadPluginRepo).toHaveBeenCalledWith('p', 'inst-1');
    });

    it('routes a mid-session latency change from the native host to the sink', async () => {
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-1',
            parameters: [],
            latency_samples: 0,
            latency_ms: 0,
        });
        const onLatencyMs = vi.fn<(latencyMs: number) => void>();

        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            onLatencyMs,
        });
        await vi.waitFor(() => expect(onLatencyMs).toHaveBeenCalledWith(0));

        // The plugin flips its latency mid-session (oversampling on): the host
        // re-queries and pushes plugin-latency-changed.
        emitLatencyChange({ instance_id: 'inst-1', latency_ms: 21.5 });

        expect(onLatencyMs).toHaveBeenLastCalledWith(21.5);
        expect(onLatencyMs).toHaveBeenCalledTimes(2);

        // A second, independent change must land too — the subscription is not
        // one-shot, and a restart that arrives while the host is still settling
        // the previous one still ends up here.
        emitLatencyChange({ instance_id: 'inst-1', latency_ms: 3 });

        expect(onLatencyMs).toHaveBeenLastCalledWith(3);
        expect(onLatencyMs).toHaveBeenCalledTimes(3);
    });

    it('routes each change only to the instance that reported it', async () => {
        mocks.loadPluginRepo.mockResolvedValue({
            instance_id: 'ignored',
            parameters: [],
            latency_samples: 0,
            latency_ms: 0,
        });
        const firstSink = vi.fn<(latencyMs: number) => void>();
        const secondSink = vi.fn<(latencyMs: number) => void>();

        await Promise.all([
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                onLatencyMs: firstSink,
            }),
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-2',
                onLatencyMs: secondSink,
            }),
        ]);
        await vi.waitFor(() => expect(secondSink).toHaveBeenCalledWith(0));

        emitLatencyChange({ instance_id: 'inst-2', latency_ms: 8 });

        expect(secondSink).toHaveBeenLastCalledWith(8);
        expect(firstSink).toHaveBeenCalledTimes(1);
        expect(firstSink).toHaveBeenLastCalledWith(0);
    });

    it('stops routing changes for an unloaded instance', async () => {
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-1',
            parameters: [],
            latency_samples: 0,
            latency_ms: 4,
        });
        mocks.unloadPluginRepo.mockResolvedValue({ unloadedInstanceIds: ['inst-1'], errors: [], reports: [] });
        const onLatencyMs = vi.fn<(latencyMs: number) => void>();

        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            onLatencyMs,
        });
        await vi.waitFor(() => expect(onLatencyMs).toHaveBeenCalledWith(4));

        await unloadPlugin('inst-1');
        emitLatencyChange({ instance_id: 'inst-1', latency_ms: 99 });

        expect(externalPluginActivationStore.value?.byInstanceId['inst-1']).toBeUndefined();
        expect(onLatencyMs).toHaveBeenCalledTimes(1);
        expect(onLatencyMs).not.toHaveBeenCalledWith(99);
    });

    it('subscribes to the native push exactly once across every activation in this file', async () => {
        mocks.loadPluginRepo.mockResolvedValue({
            instance_id: 'ignored',
            parameters: [],
            latency_samples: 0,
            latency_ms: 0,
        });

        await Promise.all([
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-1',
                onLatencyMs: vi.fn(),
            }),
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-2',
                onLatencyMs: vi.fn(),
            }),
            activateExternalPlugin({
                pluginId: 'p',
                instanceId: 'inst-3',
                onLatencyMs: vi.fn(),
            }),
        ]);
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(3));

        // The native event is a broadcast: one listener per instance would hand
        // every listener every other plugin's changes. Counted outside vi.fn so
        // per-test clearAllMocks cannot hide an extra subscription.
        expect(subscribeCount).toBe(1);
    });

    it('does not report latency when instantiation fails', async () => {
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('boom'));
        const onLatencyMs = vi.fn<(latencyMs: number) => void>();

        await activateExternalPlugin({
            pluginId: 'p',
            instanceId: 'inst-1',
            onLatencyMs,
        });

        await vi.waitFor(() => expect(loadedExternalInstances.has('inst-1')).toBe(false));
        expect(onLatencyMs).not.toHaveBeenCalled();

        // The failed instance's sink is gone too, so a stray push cannot revive it.
        emitLatencyChange({ instance_id: 'inst-1', latency_ms: 30 });
        expect(onLatencyMs).not.toHaveBeenCalled();
    });

    it('marks carried live edits as locally edited across restore, adoption, and overtaken acceptance', async () => {
        // 1. Fresh load with carried state
        carriedExternalPluginStates.set('inst-carry', { pluginId: 'p', stateChunk: SAVED_CHUNK });
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-carry',
            plugin_id: 'p',
            name: 'P',
            parameters: [],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 1,
        });
        await expect(
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-carry', stateChunk: 'b3RoZXI=' })
        ).resolves.toEqual({ status: 'active' });
        expect(acceptedExternalPluginStates.has('inst-carry')).toBe(false);
        expect(locallyEditedExternalInstances.has('inst-carry')).toBe(true);

        // 2. Adopted instance with carried state
        carriedExternalPluginStates.set('inst-adopt-carry', { pluginId: 'p', stateChunk: SAVED_CHUNK });
        mocks.loadPluginRepo.mockResolvedValueOnce({
            disposition: 'adopted',
            instance_id: 'inst-adopt-carry',
            plugin_id: 'p',
            name: 'P',
            parameters: [],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 2,
        });
        await expect(
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-adopt-carry', stateChunk: 'b3RoZXI=' })
        ).resolves.toEqual({ status: 'active' });
        expect(acceptedExternalPluginStates.has('inst-adopt-carry')).toBe(false);
        expect(locallyEditedExternalInstances.has('inst-adopt-carry')).toBe(true);

        // 3. Adopted instance without carry records accepted baseline
        mocks.loadPluginRepo.mockResolvedValueOnce({
            disposition: 'adopted',
            instance_id: 'inst-adopt-clean',
            plugin_id: 'p',
            name: 'P',
            parameters: [],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 3,
        });
        await expect(
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-adopt-clean', stateChunk: SAVED_CHUNK })
        ).resolves.toEqual({ status: 'active' });
        expect(acceptedExternalPluginStates.get('inst-adopt-clean')?.stateChunk).toBe(SAVED_CHUNK);
        expect(locallyEditedExternalInstances.has('inst-adopt-clean')).toBe(false);

        // 4. Overtaken activation with accepted carry marks locallyEditedExternalInstances
        const overtakenTask = Promise.resolve({ status: 'active' as const });
        externalPluginActivationTasks.set('inst-overtaken', overtakenTask);
        overtakenExternalPluginActivations.set(overtakenTask, {
            left: 'accepted-carry',
            carried: { pluginId: 'p', stateChunk: SAVED_CHUNK },
            attachment: { status: 'active' },
        });
        settleOvertakenActivation('inst-overtaken');
        expect(locallyEditedExternalInstances.has('inst-overtaken')).toBe(true);
    });

    it('records failed restore chunks and accepted baselines across retryLoadedRestore, and forgetPluginInstance clears sync tracking', async () => {
        mocks.loadPluginRepo.mockResolvedValueOnce({
            instance_id: 'inst-retry',
            plugin_id: 'p',
            name: 'P',
            parameters: [],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 1,
        });
        mocks.setPluginStateRepo.mockRejectedValueOnce(new Error('first reject'));
        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-retry', stateChunk: SAVED_CHUNK });
        expect(failedExternalPluginRestoreChunks.get('inst-retry')?.stateChunk).toBe(SAVED_CHUNK);

        mocks.setPluginStateRepo.mockRejectedValueOnce(new Error('retry reject'));
        await activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-retry', stateChunk: 'c2Vjb25k' });
        expect(failedExternalPluginRestoreChunks.get('inst-retry')?.stateChunk).toBe('c2Vjb25k');

        mocks.setPluginStateRepo.mockResolvedValueOnce(undefined);
        await expect(
            activateExternalPlugin({ pluginId: 'p', instanceId: 'inst-retry', stateChunk: 'dGhpcmQ=' })
        ).resolves.toEqual({ status: 'active' });
        expect(failedExternalPluginRestoreChunks.has('inst-retry')).toBe(false);
        expect(acceptedExternalPluginStates.get('inst-retry')?.stateChunk).toBe('dGhpcmQ=');

        locallyEditedExternalInstances.add('inst-retry');
        failedExternalPluginRestoreChunks.set('inst-retry', {
            stateChunk: 'dGhpcmQ=',
            authorityToken: externalPluginStateCaptureAuthority.current('inst-retry'),
        });
        externalPluginRemoteStateMessages.set('inst-retry', {
            stateChunk: 'dGhpcmQ=',
            authorityToken: externalPluginStateCaptureAuthority.current('inst-retry'),
            message: 'notice',
            outcome: 'conflict',
        });

        forgetPluginInstance('inst-retry');
        expect(acceptedExternalPluginStates.has('inst-retry')).toBe(false);
        expect(locallyEditedExternalInstances.has('inst-retry')).toBe(false);
        expect(externalPluginRemoteStateMessages.has('inst-retry')).toBe(false);
        expect(failedExternalPluginRestoreChunks.has('inst-retry')).toBe(false);
    });
});
