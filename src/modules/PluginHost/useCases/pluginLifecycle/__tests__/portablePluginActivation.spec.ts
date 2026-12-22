import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import { unloadPluginCarryingLiveState } from '../unloadPluginCarryingLiveState';

const mocks = vi.hoisted(() => ({
    loadPluginRepo: vi.fn<(pluginId: string, instanceId: string) => Promise<unknown>>(),
    setPluginStateRepo: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    getPluginStateRepo: vi.fn<(instanceId: string) => Promise<Uint8Array>>(),
    warn: vi.fn<(message: string) => void>(),
}));

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: mocks.loadPluginRepo }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: mocks.setPluginStateRepo }));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({ getPluginState: mocks.getPluginStateRepo }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

// base64 'c2F2ZWQ=' decodes to the bytes of "saved".
const SAVED_CHUNK = 'c2F2ZWQ=';
const SAVED_BYTES = new Uint8Array([115, 97, 118, 101, 100]);
const SAVED_ID = 'path-hash-old';
const PORTABLE_ID = 'clap:com.vendor.reverb';
const INSTANCE = 'inst-portable';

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
    });

    it('loads a moved plugin under its new path id and restores its saved state', async () => {
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));

        await expect(activate({ stateChunk: SAVED_CHUNK })).resolves.toEqual({ status: 'active' });

        expect(loadIds()).toEqual(['path-hash-new']);
        expect(mocks.setPluginStateRepo).toHaveBeenCalledWith(INSTANCE, SAVED_BYTES);
    });

    it('restores unsaved edits carried under the project id when a rescan changed the load id', async () => {
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));
        carriedExternalPluginStates.set(INSTANCE, { pluginId: SAVED_ID, stateChunk: SAVED_CHUNK });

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
            'Install it and scan plugin folders. Error: second refusal';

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
            'Big Reverb is not among the scanned plugins. Its settings are kept in the project. ' +
                'Install it and scan plugin folders. Error: not in registry'
        );
    });

    it('shows the native reason alone when a scanned row matched, with no second attempt', async () => {
        scan(ScannedPluginDummy.create({ id: 'path-hash-new' }));
        mocks.loadPluginRepo.mockRejectedValue(new Error('quarantined'));

        await activate();

        expect(loadIds()).toEqual(['path-hash-new']);
        expect(slotMessage()).toBe('Error: quarantined');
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
