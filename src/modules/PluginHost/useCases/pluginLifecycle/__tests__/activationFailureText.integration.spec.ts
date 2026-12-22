import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { ScannedPluginDummy } from '../../../__tests__/ScannedPluginDummy';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../../stores/externalPluginActivationStore';
import { defaultPluginScanState, pluginScanStore } from '../../../stores/pluginScanStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { clearExternalPluginRestoreFailure } from '../clearExternalPluginRestoreFailure';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { failUnresponsiveExternalPlugins } from '../failUnresponsiveExternalPlugins';

const mocks = vi.hoisted(() => ({
    warn: vi.fn<(...args: unknown[]) => void>(),
    notify: vi.fn<(message: string, kind: string) => void>(),
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

const INSTANCE = 'inst-text';
// base64 'c2F2ZWQ=' decodes to the bytes of "saved".
const SAVED_CHUNK = 'c2F2ZWQ=';

/** What Electron rejects a command with when the main process threw `text`. */
function refusedByHost(command: string, text: string): Error {
    return new Error(`Error invoking remote method 'sourdaw:invoke:${command}': Error: ${text}`);
}

/** A desktop bridge whose load and state restore answer as told, through the real repositories. */
function installBridge({ load, restore }: { load?: Error; restore?: Error }): void {
    vi.stubGlobal('sourdaw', {
        invoke: (command: string) => {
            if (command !== 'load_plugin') {
                return Promise.resolve(undefined);
            }
            return load ? Promise.reject(load) : Promise.resolve({ instance_id: INSTANCE, parameters: [] });
        },
        invokeBinary: () => (restore ? Promise.reject(restore) : Promise.resolve(undefined)),
        listen: () => () => {},
    });
    onTestFinished(() => {
        vi.unstubAllGlobals();
    });
}

function activate(stateChunk?: string) {
    return activateExternalPlugin({
        pluginId: 'path-hash-old',
        portableId: 'clap:com.vendor.reverb',
        pluginName: 'Big Reverb',
        instanceId: INSTANCE,
        stateChunk,
    });
}

function slotMessage(): string | undefined {
    return externalPluginActivationStore.value?.byInstanceId[INSTANCE]?.message;
}

/** The text of every error the warnings carried as the cause of the one they logged. */
function loggedCauses(): string[] {
    return mocks.warn.mock.calls
        .flat()
        .flatMap((value) => (value instanceof Error && value.cause instanceof Error ? [value.cause.message] : []));
}

describe('the text a failed activation shows on its slot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLoadedExternalPlugins();
        clearExternalPluginRestoreFailure(INSTANCE);
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        pluginScanStore.set(defaultPluginScanState);
    });

    it('shows a refused load of a missing plugin in the host’s words, and logs Electron’s whole error', async () => {
        const refusal = refusedByHost('load_plugin', 'Plugin com.vendor.reverb is not in the plugin registry.');
        installBridge({ load: refusal });

        await activate();

        expect(slotMessage()).toBe(
            'Big Reverb (CLAP) is not among the scanned plugins. Its settings are kept in the project. ' +
                'Install it and scan plugin folders. Plugin com.vendor.reverb is not in the plugin registry.'
        );
        expect(loggedCauses()).toContain(refusal.message);
    });

    it('shows a refused load of a scanned plugin as the host’s words alone', async () => {
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [ScannedPluginDummy.create({ id: 'path-hash-new' })],
        });
        installBridge({ load: refusedByHost('load_plugin', "plugin 'Big Reverb' failed to activate") });

        await activate();

        expect(slotMessage()).toBe("plugin 'Big Reverb' failed to activate");
    });

    it('shows a refused state restore in the host’s words', async () => {
        installBridge({
            restore: refusedByHost('set_plugin_state_bytes', '[CLAP] state.load() failed for Big Reverb'),
        });

        await activate(SAVED_CHUNK);

        expect(slotMessage()).toBe('[CLAP] state.load() failed for Big Reverb');
    });

    it('names an unresponsive plugin by its device, never by its saved id', async () => {
        installBridge({
            restore: refusedByHost('set_plugin_state_bytes', 'plugin-unresponsive: Plugin stopped responding'),
        });

        await activate(SAVED_CHUNK);

        const expected = 'Big Reverb stopped responding; it is silent until it answers again or is reloaded.';
        expect(slotMessage()).toBe(expected);

        failUnresponsiveExternalPlugins(new Set([INSTANCE]), new Map());

        expect(slotMessage()).toBe(expected);
        expect(mocks.notify).toHaveBeenLastCalledWith(expected, 'error');
    });
});
