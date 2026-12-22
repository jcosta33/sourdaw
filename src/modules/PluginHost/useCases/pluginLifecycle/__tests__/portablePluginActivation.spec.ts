import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { ScannedPluginDummy } from '../../../__tests__/ScannedPluginDummy';
import { type ScannedPlugin } from '../../../models/ScannedPlugin';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../../stores/externalPluginActivationStore';
import { defaultPluginScanState, pluginScanStore } from '../../../stores/pluginScanStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { carriedExternalPluginStates } from '../carriedExternalPluginStates';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { readExternalPluginStateForCapture } from '../readExternalPluginStateForCapture';
import { resetExternalPluginRuntimeForGraphRebuild } from '../resetExternalPluginRuntimeForGraphRebuild';
import { unloadPluginCarryingLiveState } from '../unloadPluginCarryingLiveState';
import { unloadPluginsBeforeProjectSwitch } from '../unloadPluginsBeforeProjectSwitch';

const mocks = vi.hoisted(() => ({
    loadPluginRepo: vi.fn<(pluginId: string, instanceId: string) => Promise<unknown>>(),
    setPluginStateRepo: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    getPluginStateRepo: vi.fn<(instanceId: string) => Promise<Uint8Array>>(),
    warn: vi.fn<(message: string) => void>(),
    unloadPluginRepo: vi.fn<(instanceId?: string) => Promise<unknown>>(),
    notify: vi.fn<(message: string, kind: string) => void>(),
}));

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: mocks.loadPluginRepo }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: mocks.setPluginStateRepo }));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({ getPluginState: mocks.getPluginStateRepo }));
vi.mock('../../../repositories/pluginBridge/unloadPlugin', () => ({ unloadPlugin: mocks.unloadPluginRepo }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

// base64 'c2F2ZWQ=' decodes to the bytes of "saved".
const SAVED_CHUNK = 'c2F2ZWQ=';
const SAVED_BYTES = new Uint8Array([115, 97, 118, 101, 100]);
const SAVED_ID = 'path-hash-old';
const PORTABLE_ID = 'clap:com.vendor.reverb';
const INSTANCE = 'inst-portable';
const LIVE_BYTES = new Uint8Array([108, 105, 118, 101]);
const OTHER_PLUGIN = { descriptor_id: 'com.vendor.other' };

function scan(...plugins: ScannedPlugin[]): void {
    pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: plugins });
}

function activate(overrides?: Partial<Parameters<typeof activateExternalPlugin>[0]>) {
    return activateExternalPlugin({
        pluginId: SAVED_ID,
        portableId: PORTABLE_ID,
        pluginName: 'Big Reverb',
        instanceId: INSTANCE,
        ...overrides,
    });
}

function loadIds(): string[] {
    return mocks.loadPluginRepo.mock.calls.map(([pluginId]) => pluginId);
}

function slotMessage(): string | undefined {
    return externalPluginActivationStore.value?.byInstanceId[INSTANCE]?.message;
}

async function capturedPortableId(): Promise<string | undefined> {
    const read = await readExternalPluginStateForCapture(INSTANCE);
    if (read.status !== 'captured') {
        throw new Error(`expected a captured read, got ${read.status}`);
    }
    return read.portableId;
}

describe('activating a plugin by its portable id', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLoadedExternalPlugins();
        carriedExternalPluginStates.clear();
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        scan();
        mocks.loadPluginRepo.mockReset();
        mocks.loadPluginRepo.mockResolvedValue({ instance_id: INSTANCE, parameters: [] });
        mocks.setPluginStateRepo.mockResolvedValue(undefined);
        mocks.getPluginStateRepo.mockResolvedValue(SAVED_BYTES);
        mocks.unloadPluginRepo.mockResolvedValue({ unloadedInstanceIds: [INSTANCE], errors: [], reports: [] });
    });

    it('holds a project-switch unload until the second load has settled', async () => {
        const firstLoad = Promise.withResolvers<unknown>();
        const secondLoad = Promise.withResolvers<unknown>();
        mocks.loadPluginRepo.mockReturnValueOnce(firstLoad.promise).mockReturnValueOnce(secondLoad.promise);
        // A failed assertion must not leave the instance's lifecycle turn held for the cases after it.
        onTestFinished(() => secondLoad.resolve({ instance_id: INSTANCE, parameters: [] }));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const activation = activate();
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1));
        const teardown = unloadPluginsBeforeProjectSwitch();

        firstLoad.reject(new Error('not in registry'));
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(2));
        // Run everything the refusal set off, without reaching the teardown read's deadline.
        await vi.advanceTimersByTimeAsync(0);

        expect(mocks.unloadPluginRepo).not.toHaveBeenCalled();

        secondLoad.resolve({ instance_id: INSTANCE, parameters: [] });
        await Promise.all([activation, teardown]);

        expect(mocks.unloadPluginRepo).toHaveBeenCalledTimes(1);
    });

    /** Edit the loaded instance, then remove its device: its live state is now the carry. */
    async function removeWithUnsavedEdits(): Promise<void> {
        mocks.getPluginStateRepo.mockResolvedValue(LIVE_BYTES);
        await unloadPluginCarryingLiveState(INSTANCE);
        mocks.setPluginStateRepo.mockClear();
    }

    function restoredBytes(): Uint8Array[] {
        return mocks.setPluginStateRepo.mock.calls.map(([, state]) => state);
    }

    it('restores the saved chunk and names the stand-in whose edits the original found elsewhere cannot take', async () => {
        const standIn = ScannedPluginDummy.create({ id: SAVED_ID, name: 'Other Reverb', ...OTHER_PLUGIN });
        scan(standIn);
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        scan(standIn, ScannedPluginDummy.create({ id: 'path-hash-new' }));

        await activate({ stateChunk: SAVED_CHUNK });

        expect(loadIds()).toEqual([SAVED_ID, 'path-hash-new']);
        expect(restoredBytes()).toEqual([SAVED_BYTES]);
        expect(mocks.notify.mock.calls).toEqual([
            [
                'Unsaved edits in Other Reverb could not be restored, because Big Reverb is loaded in its place.',
                'warning',
            ],
        ]);
    });

    it('does not give a plugin found elsewhere edits that carry no portable id, and says so', async () => {
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));

        await activate({ stateChunk: SAVED_CHUNK });

        expect(restoredBytes()).toEqual([SAVED_BYTES]);
        expect(mocks.notify.mock.calls).toEqual([
            [
                'Unsaved edits in another plugin could not be restored, because Big Reverb is loaded in its place.',
                'warning',
            ],
        ]);
    });

    it('gives a moved plugin its held edits when it loads by its descriptor id with no scanned row', async () => {
        scan(ScannedPluginDummy.create({ id: SAVED_ID }));
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        scan();
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('not in registry'));

        await activate({ stateChunk: SAVED_CHUNK });

        expect(loadIds()).toEqual([SAVED_ID, SAVED_ID, 'com.vendor.reverb']);
        expect(restoredBytes()).toEqual([LIVE_BYTES]);
    });

    it('keeps the edits of a plugin both times loaded by its descriptor id, with no scanned row', async () => {
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('not in registry'));
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('not in registry'));

        await activate({ stateChunk: SAVED_CHUNK });

        expect(loadIds()).toEqual([SAVED_ID, 'com.vendor.reverb', SAVED_ID, 'com.vendor.reverb']);
        expect(restoredBytes()).toEqual([LIVE_BYTES]);
        expect(mocks.notify).not.toHaveBeenCalled();
        // The device's own id, so a capture has no id to add.
        await expect(capturedPortableId()).resolves.toBe(PORTABLE_ID);
    });

    it('judges held edits by the plugin a taken-over load holds, not the id the device names by then', async () => {
        scan(ScannedPluginDummy.create({ id: SAVED_ID }));
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        scan();
        const secondLoad = Promise.withResolvers<unknown>();
        mocks.loadPluginRepo.mockReset();
        mocks.loadPluginRepo
            .mockRejectedValueOnce(new Error('not in registry'))
            .mockReturnValueOnce(secondLoad.promise);
        onTestFinished(() => secondLoad.resolve({ instance_id: INSTANCE, parameters: [] }));
        const overtaken = activate({ stateChunk: SAVED_CHUNK });
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(2));
        mocks.unloadPluginRepo.mockRejectedValueOnce(new Error('bridge down'));
        const rebuild = resetExternalPluginRuntimeForGraphRebuild();
        secondLoad.resolve({ instance_id: INSTANCE, parameters: [] });
        await overtaken;
        await expect(rebuild).rejects.toThrow('bridge down');

        await activate({ portableId: 'clap:com.vendor.other', stateChunk: SAVED_CHUNK });

        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(2);
        expect(restoredBytes()).toEqual([LIVE_BYTES]);
    });

    it('gives the edits to the named plugin when the saved id is its descriptor id and they carry no portable id', async () => {
        const saved = { pluginId: 'com.vendor.reverb', stateChunk: SAVED_CHUNK };
        await activate(saved);
        await removeWithUnsavedEdits();
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));

        await activate(saved);

        expect(loadIds()).toEqual(['com.vendor.reverb', 'path-hash-new']);
        expect(restoredBytes()).toEqual([LIVE_BYTES]);
    });

    it.each([
        ['the same plugin moved to a new path', [{ id: SAVED_ID }], [{ id: 'path-hash-new' }]],
        ['no row is known when it comes back', [{ id: SAVED_ID }], []],
    ])('keeps the unsaved edits when %s', async (_name, before, after) => {
        scan(...before.map((row) => ScannedPluginDummy.create(row)));
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        scan(...after.map((row) => ScannedPluginDummy.create(row)));

        await activate({ stateChunk: SAVED_CHUNK });

        expect(restoredBytes()).toEqual([LIVE_BYTES]);
    });

    it('gives the edits to another plugin now at the saved path', async () => {
        scan(ScannedPluginDummy.create({ id: SAVED_ID }));
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        scan(ScannedPluginDummy.create({ id: SAVED_ID, ...OTHER_PLUGIN }));

        await activate({ stateChunk: SAVED_CHUNK });

        expect(restoredBytes()).toEqual([LIVE_BYTES]);
    });

    it('says so when the plugin with another descriptor id refuses the unsaved edits', async () => {
        scan(ScannedPluginDummy.create({ id: SAVED_ID }));
        await activate({ stateChunk: SAVED_CHUNK });
        await removeWithUnsavedEdits();
        scan(ScannedPluginDummy.create({ id: SAVED_ID, ...OTHER_PLUGIN }));
        mocks.setPluginStateRepo.mockRejectedValueOnce(new Error('state refused'));

        await activate({ stateChunk: SAVED_CHUNK });

        expect(mocks.notify).toHaveBeenCalledWith(
            'Unsaved edits in Big Reverb could not be restored after the plugin was reloaded.',
            'warning'
        );
    });

    it('gives edits removed again mid-restore to the plugin now at the saved path', async () => {
        scan(ScannedPluginDummy.create({ id: SAVED_ID }));
        await activate();
        await removeWithUnsavedEdits();
        scan();
        const restore = Promise.withResolvers<void>();
        mocks.setPluginStateRepo.mockReturnValueOnce(restore.promise);
        const activation = activate();
        await vi.waitFor(() => expect(mocks.setPluginStateRepo).toHaveBeenCalledTimes(1));
        const removal = unloadPluginCarryingLiveState(INSTANCE);
        restore.resolve();
        await Promise.all([activation, removal]);
        mocks.setPluginStateRepo.mockClear();
        scan(ScannedPluginDummy.create({ id: SAVED_ID, ...OTHER_PLUGIN }));

        await activate({ portableId: undefined, stateChunk: SAVED_CHUNK });

        expect(restoredBytes()).toEqual([LIVE_BYTES]);
    });

    it('loads a moved plugin under its new path id and restores its saved state', async () => {
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));

        await expect(activate({ stateChunk: SAVED_CHUNK })).resolves.toEqual({ status: 'active' });

        expect(loadIds()).toEqual(['path-hash-new']);
        expect(mocks.setPluginStateRepo).toHaveBeenCalledWith(INSTANCE, SAVED_BYTES);
    });

    it('restores unsaved edits carried under the project id when a rescan changed the load id', async () => {
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));
        carriedExternalPluginStates.set(INSTANCE, {
            pluginId: SAVED_ID,
            portableId: PORTABLE_ID,
            stateChunk: SAVED_CHUNK,
        });

        await activate();

        expect(mocks.setPluginStateRepo).toHaveBeenCalledWith(INSTANCE, SAVED_BYTES);
    });

    it('asks for the saved id and then the descriptor id once when the scan list is empty', async () => {
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('not in registry'));

        await expect(activate()).resolves.toEqual({ status: 'active' });

        expect(loadIds()).toEqual([SAVED_ID, 'com.vendor.reverb']);
    });

    it('splits a descriptor id that contains colons on the first colon only', async () => {
        mocks.loadPluginRepo.mockRejectedValueOnce(new Error('not in registry'));

        await activate({ portableId: 'clap:urn:vendor:reverb' });

        expect(loadIds()).toEqual([SAVED_ID, 'urn:vendor:reverb']);
    });

    it('names the missing plugin, keeps both reasons in the log and shows the second word for word', async () => {
        mocks.loadPluginRepo
            .mockRejectedValueOnce(new Error('first refusal'))
            .mockRejectedValueOnce(new Error('second refusal'));
        const message =
            'Big Reverb (CLAP) is not among the scanned plugins. Its settings are kept in the project. ' +
            'Install it and scan plugin folders. second refusal';

        await expect(activate()).resolves.toEqual({ status: 'failed', stage: 'load', reason: message });

        expect(slotMessage()).toBe(message);
        expect(loadIds()).toEqual([SAVED_ID, 'com.vendor.reverb']);
        const logged = mocks.warn.mock.calls.flat().join('\n');
        expect(logged).toContain('first refusal');
        expect(logged).toContain('second refusal');
    });

    it('omits the format and tries only once when the device has no portable id', async () => {
        mocks.loadPluginRepo.mockRejectedValue(new Error('not in registry'));

        await activate({ portableId: undefined });

        expect(loadIds()).toEqual([SAVED_ID]);
        expect(slotMessage()).toBe(
            'Big Reverb was not found where this project last used it. Its settings are kept in the project. ' +
                'Put it back there and scan plugin folders. not in registry'
        );
    });

    it('shows the native reason alone when a scanned row matched, with no second attempt', async () => {
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));
        mocks.loadPluginRepo.mockRejectedValue(new Error('quarantined'));

        await activate();

        expect(loadIds()).toEqual(['path-hash-new']);
        expect(slotMessage()).toBe('quarantined');
    });

    it('does not try the descriptor id once the activation is no longer current', async () => {
        let current = true;
        mocks.loadPluginRepo.mockImplementation(() => {
            current = false;
            return Promise.reject(new Error('not in registry'));
        });

        await activate({ reloadIdentity: { projectId: 'p', deviceId: 'd', isCurrent: () => current } });

        expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1);
    });

    it('does not ask by descriptor id once a removal of the instance is waiting', async () => {
        const firstLoad = Promise.withResolvers<unknown>();
        mocks.loadPluginRepo.mockReturnValueOnce(firstLoad.promise);
        const activation = activate();
        await vi.waitFor(() => expect(mocks.loadPluginRepo).toHaveBeenCalledTimes(1));
        const removal = unloadPluginCarryingLiveState(INSTANCE);

        firstLoad.reject(new Error('not in registry'));
        await Promise.all([activation, removal]);

        expect(loadIds()).toEqual([SAVED_ID]);
    });

    it.each([
        ['with the scan list present', [ScannedPluginDummy.create({ id: SAVED_ID })]],
        ['with the scan list empty', []],
    ])('asks for the same load id for an unmoved plugin after a window reload %s', async (_name, rows) => {
        scan(...rows);
        await activate();

        // A reload starts a new renderer: nothing is loaded here, while the native side still holds it.
        clearLoadedExternalPlugins();
        await activate();

        expect(loadIds()).toEqual([SAVED_ID, SAVED_ID]);
    });

    it('records the portable id of the row it loaded for the next capture', async () => {
        scan(ScannedPluginDummy.create({ id: SAVED_ID, descriptor_id: 'com.vendor.reverb2' }));

        await activate();

        await expect(capturedPortableId()).resolves.toBe('clap:com.vendor.reverb2');
    });

    it('records no portable id when no row was known at load', async () => {
        await activate();
        scan(ScannedPluginDummy.create({ id: SAVED_ID }));

        await expect(capturedPortableId()).resolves.toBeUndefined();
    });

    it('drops the recorded portable id with the instance', async () => {
        scan(ScannedPluginDummy.create({ id: SAVED_ID }));
        await activate();
        clearLoadedExternalPlugins();
        scan();

        await activate();

        await expect(capturedPortableId()).resolves.toBeUndefined();
    });
});
