import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ScannedPluginDummy } from '../../../__tests__/ScannedPluginDummy';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../../stores/externalPluginActivationStore';
import { defaultPluginScanState, pluginScanStore } from '../../../stores/pluginScanStore';
import { defaultPluginSafeStartState, pluginSafeStartStore } from '../../../stores/pluginSafeStartStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { enableSafeStartExternalPlugin } from '../enableSafeStartExternalPlugin';
import { readExternalPluginStateForCapture } from '../readExternalPluginStateForCapture';
import { setPluginSafeStartPolicy } from '../setPluginSafeStartPolicy';

const mocks = vi.hoisted(() => ({
    beginSafeStartPluginLoad: vi.fn<
        (entry: { instanceId: string; pluginId: string; pluginName: string }) => Promise<void> | undefined
    >(() => Promise.resolve()),
    endSafeStartPluginLoad: vi.fn<(instanceId: string) => Promise<void> | undefined>(() => Promise.resolve()),
    loadPluginRepo: vi.fn<(pluginId: string, instanceId: string) => Promise<unknown>>(),
    setPluginStateRepo: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    getPluginStateRepo: vi.fn<(instanceId: string) => Promise<Uint8Array>>(),
    unloadPluginRepo: vi.fn<() => Promise<{ unloadedInstanceIds: string[]; errors: unknown[]; reports: unknown[] }>>(),
    subscribeLatency: vi.fn<() => Promise<() => void>>(() => Promise.resolve(() => {})),
}));

vi.mock('../../../repositories/pluginBridge/beginSafeStartPluginLoad', () => ({
    beginSafeStartPluginLoad: mocks.beginSafeStartPluginLoad,
}));
vi.mock('../../../repositories/pluginBridge/endSafeStartPluginLoad', () => ({
    endSafeStartPluginLoad: mocks.endSafeStartPluginLoad,
}));
vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({
    loadPlugin: mocks.loadPluginRepo,
}));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({
    setPluginState: mocks.setPluginStateRepo,
}));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({
    getPluginState: mocks.getPluginStateRepo,
}));
vi.mock('../../../repositories/pluginBridge/unloadPlugin', () => ({
    unloadPlugin: mocks.unloadPluginRepo,
}));
vi.mock('../../../repositories/pluginBridge/onPluginLatencyChanged', () => ({
    onPluginLatencyChanged: mocks.subscribeLatency,
}));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const PLUGIN_A = ScannedPluginDummy.create({
    id: 'plugin-a',
    name: 'Synth A',
    descriptor_id: 'com.vendor.syntha',
});
const PLUGIN_B = ScannedPluginDummy.create({
    id: 'plugin-b',
    name: 'Reverb B',
    descriptor_id: 'com.vendor.reverbb',
});

describe('safe-start plugin policy and crash markers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLoadedExternalPlugins();
        pluginSafeStartStore.set(defaultPluginSafeStartState);
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [PLUGIN_A, PLUGIN_B] });
        mocks.beginSafeStartPluginLoad.mockResolvedValue(undefined);
        mocks.endSafeStartPluginLoad.mockResolvedValue(undefined);
        mocks.loadPluginRepo.mockImplementation(async (pluginId, instanceId) => ({
            disposition: 'loaded',
            instance_id: instanceId,
            plugin_id: pluginId,
            name: pluginId,
            parameters: [],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 'eng-1',
        }));
        mocks.setPluginStateRepo.mockResolvedValue(undefined);
        mocks.unloadPluginRepo.mockResolvedValue({ unloadedInstanceIds: [], errors: [], reports: [] });
    });

    it('skip-all withholds loadPlugin, marks the slot disabled, and preserves saved state on capture', async () => {
        setPluginSafeStartPolicy({ mode: 'skip-all' });

        const outcome = await activateExternalPlugin({
            pluginId: PLUGIN_A.id,
            pluginName: PLUGIN_A.name,
            instanceId: 'inst-a',
            stateChunk: 'c2F2ZWQ=',
        });

        expect(mocks.loadPluginRepo).not.toHaveBeenCalled();
        expect(mocks.beginSafeStartPluginLoad).not.toHaveBeenCalled();
        expect(outcome).toEqual({
            status: 'disabled',
            message: 'Switched off for safe start — settings and automation are preserved.',
        });
        expect(externalPluginActivationStore.value?.byInstanceId['inst-a']).toEqual({
            status: 'disabled',
            message: 'Switched off for safe start — settings and automation are preserved.',
        });

        const capture = await readExternalPluginStateForCapture('inst-a');
        expect(capture).toEqual({ status: 'preserve', reason: 'not-loaded' });
    });

    it('skip-plugins skips only the named crashing pluginId and activates others normally', async () => {
        setPluginSafeStartPolicy({
            mode: 'skip-plugins',
            skippedPluginIds: [PLUGIN_A.id],
            skippedPluginNames: [PLUGIN_A.name],
        });

        const [outcomeA, outcomeB] = await Promise.all([
            activateExternalPlugin({
                pluginId: PLUGIN_A.id,
                pluginName: PLUGIN_A.name,
                instanceId: 'inst-a',
            }),
            activateExternalPlugin({
                pluginId: PLUGIN_B.id,
                pluginName: PLUGIN_B.name,
                instanceId: 'inst-b',
            }),
        ]);

        expect(outcomeA.status).toBe('disabled');
        expect(outcomeB).toEqual({ status: 'active' });
        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1);
        expect(mocks.loadPluginRepo).toHaveBeenCalledWith(PLUGIN_B.id, 'inst-b', undefined);
        expect(externalPluginActivationStore.value?.byInstanceId['inst-a']?.status).toBe('disabled');
        expect(externalPluginActivationStore.value?.byInstanceId['inst-b']).toEqual({ status: 'active' });
    });

    it('enableSafeStartExternalPlugin clears the disabled slot and activates only that instance while others stay skipped', async () => {
        setPluginSafeStartPolicy({ mode: 'skip-all' });

        await activateExternalPlugin({ pluginId: PLUGIN_A.id, pluginName: PLUGIN_A.name, instanceId: 'inst-a' });
        await activateExternalPlugin({ pluginId: PLUGIN_B.id, pluginName: PLUGIN_B.name, instanceId: 'inst-b' });
        expect(mocks.loadPluginRepo).not.toHaveBeenCalled();

        enableSafeStartExternalPlugin('inst-a');
        expect(externalPluginActivationStore.value?.byInstanceId['inst-a']).toBeUndefined();
        expect(externalPluginActivationStore.value?.byInstanceId['inst-b']?.status).toBe('disabled');

        const [outcomeA, outcomeB] = await Promise.all([
            activateExternalPlugin({ pluginId: PLUGIN_A.id, pluginName: PLUGIN_A.name, instanceId: 'inst-a' }),
            activateExternalPlugin({ pluginId: PLUGIN_B.id, pluginName: PLUGIN_B.name, instanceId: 'inst-b' }),
        ]);

        expect(outcomeA).toEqual({ status: 'active' });
        expect(outcomeB.status).toBe('disabled');
        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1);
        expect(mocks.loadPluginRepo).toHaveBeenCalledWith(PLUGIN_A.id, 'inst-a', undefined);
    });

    it('awaits beginSafeStartPluginLoad before loadPlugin and clears the marker in finally on success and failure', async () => {
        const markerDeferred = Promise.withResolvers<void>();
        mocks.beginSafeStartPluginLoad.mockReturnValueOnce(markerDeferred.promise);

        const pendingActivation = activateExternalPlugin({
            pluginId: PLUGIN_A.id,
            pluginName: PLUGIN_A.name,
            instanceId: 'inst-a',
            stateChunk: 'c2F2ZWQ=',
        });

        await vi.waitFor(() => {
            expect(mocks.beginSafeStartPluginLoad).toHaveBeenCalledWith({
                instanceId: 'inst-a',
                pluginId: PLUGIN_A.id,
                pluginName: PLUGIN_A.name,
            });
        });
        expect(mocks.loadPluginRepo).not.toHaveBeenCalled();

        markerDeferred.resolve();
        await pendingActivation;

        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1);
        expect(mocks.setPluginStateRepo).toHaveBeenCalledTimes(1);
        expect(mocks.endSafeStartPluginLoad).toHaveBeenCalledWith('inst-a');
        expect(mocks.beginSafeStartPluginLoad.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.loadPluginRepo.mock.invocationCallOrder[0]!
        );
        expect(mocks.setPluginStateRepo.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.endSafeStartPluginLoad.mock.invocationCallOrder[0]!
        );

        vi.clearAllMocks();
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('plugin init boom'));

        const failedOutcome = await activateExternalPlugin({
            pluginId: PLUGIN_B.id,
            pluginName: PLUGIN_B.name,
            instanceId: 'inst-b',
        });

        expect(failedOutcome.status).toBe('failed');
        expect(mocks.beginSafeStartPluginLoad).toHaveBeenCalledWith({
            instanceId: 'inst-b',
            pluginId: PLUGIN_B.id,
            pluginName: PLUGIN_B.name,
        });
        expect(mocks.endSafeStartPluginLoad).toHaveBeenCalledWith('inst-b');
    });

    it('starts loadPlugin synchronously without an extra microtask when beginSafeStartPluginLoad returns undefined', async () => {
        mocks.beginSafeStartPluginLoad.mockReturnValueOnce(undefined);

        const pendingActivation = activateExternalPlugin({
            pluginId: PLUGIN_A.id,
            pluginName: PLUGIN_A.name,
            instanceId: 'inst-sync',
        });

        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1);
        await pendingActivation;
        expect(mocks.endSafeStartPluginLoad).toHaveBeenCalledWith('inst-sync');
    });
});
