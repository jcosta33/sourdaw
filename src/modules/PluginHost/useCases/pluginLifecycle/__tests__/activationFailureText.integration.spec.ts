import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
import { isUnrecordedPluginFailure } from '../isUnrecordedPluginFailure';

const mocks = vi.hoisted(() => ({
    warn: vi.fn<(...args: unknown[]) => void>(),
    notify: vi.fn<(message: string, kind: string) => void>(),
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

const INSTANCE = 'inst-text';
// base64 'c2F2ZWQ=' decodes to the bytes of "saved".
const SAVED_CHUNK = 'c2F2ZWQ=';

/** Every production source file of the native plugins module family. */
function readPluginsModuleFamily(): string {
    const commands = resolve(process.cwd(), 'crates/sourdaw-native/src/commands');
    const pluginsDirectory = resolve(commands, 'plugins');
    const entries = readdirSync(pluginsDirectory);
    const sourceNames = entries.filter((name) => name.endsWith('.rs') && name !== 'tests.rs');
    const sortedNames = sourceNames.sort();
    const modules = sortedNames.map((name) => readFileSync(resolve(pluginsDirectory, name), 'utf8'));
    return [readFileSync(resolve(commands, 'plugins.rs'), 'utf8'), ...modules].join('\n');
}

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

const IDENTITY = { portableId: 'clap:com.vendor.reverb', pluginName: 'Big Reverb' };

function activate(stateChunk?: string, identity: { portableId?: string; pluginName?: string } = IDENTITY) {
    return activateExternalPlugin({ pluginId: 'path-hash-old', ...identity, instanceId: INSTANCE, stateChunk });
}

/** The native host's refusal for a plugin it holds no record of, as the plugins module family words it. */
function unrecorded(pluginId: string): string {
    return `Plugin ${pluginId} is not in the plugin registry and no scanned location is recorded for it. Scan the folder it is installed in to add it.`;
}

const KEPT_AND_SCAN = 'Its settings are kept in the project. Install it and scan plugin folders.';
const NOT_AT_LAST_PLACE =
    'was not found where this project last used it. Its settings are kept in the project. ' +
    'Put it back there and scan plugin folders.';
const UNRESPONSIVE = 'plugin-unresponsive: Plugin stopped responding';
const UNRESPONSIVE_TEXT = 'Big Reverb stopped responding; it is silent until it answers again or is reloaded.';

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

    it('leaves the saved path id off the slot when the host has no record of the plugin', async () => {
        const refusal = refusedByHost('load_plugin', unrecorded('path-hash-old'));
        installBridge({ load: refusal });

        await activate(undefined, { pluginName: 'Big Reverb' });

        expect(slotMessage()).toBe(`Big Reverb ${NOT_AT_LAST_PLACE}`);
        expect(mocks.warn).toHaveBeenCalledWith(
            expect.stringContaining(unrecorded('path-hash-old')),
            expect.anything()
        );
        expect(loggedCauses()).toContain(refusal.message);
    });

    it('leaves the descriptor id off the slot when the host has no record of the plugin', async () => {
        installBridge({ load: refusedByHost('load_plugin', unrecorded('com.vendor.reverb')) });

        await activate();

        expect(slotMessage()).toBe(`Big Reverb (CLAP) is not among the scanned plugins. ${KEPT_AND_SCAN}`);
    });

    it('does not call a missing plugin with no device name by its saved id', async () => {
        installBridge({ load: refusedByHost('load_plugin', unrecorded('path-hash-old')) });

        await activate(undefined, {});

        expect(slotMessage()).toBe(`This plugin ${NOT_AT_LAST_PLACE}`);
    });

    it('treats a portable id that does not parse as no portable id', async () => {
        installBridge({ load: refusedByHost('load_plugin', unrecorded('path-hash-old')) });

        await activate(undefined, { portableId: 'not-a-portable-id', pluginName: 'Big Reverb' });

        expect(slotMessage()).toBe(`Big Reverb ${NOT_AT_LAST_PLACE}`);
    });

    it('recognises the wording the native host actually gives for an unrecorded plugin', () => {
        const source = readPluginsModuleFamily();
        const wording = source.split('\n').find((line) => line.includes('is not in the plugin registry'));

        expect(isUnrecordedPluginFailure(wording ?? '')).toBe(true);
    });

    it.each([
        ['missing', []],
        ['scanned', [ScannedPluginDummy.create({ id: 'path-hash-new' })]],
    ])('says a %s plugin that stopped responding in a load did so, and logs the host’s words', async (_name, rows) => {
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: rows });
        installBridge({ load: refusedByHost('load_plugin', UNRESPONSIVE) });

        const result = await activate();

        expect(slotMessage()).toBe(UNRESPONSIVE_TEXT);
        expect(result).toMatchObject({
            status: 'failed',
            stage: 'load',
            reason: expect.stringContaining(UNRESPONSIVE),
        });
        expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining(UNRESPONSIVE), expect.anything());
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
