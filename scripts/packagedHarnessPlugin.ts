import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { dirname, toNamespacedPath } from 'node:path';

import { type Page } from 'playwright';

import { step, type DesktopWindow } from './packagedAppSession.ts';

export const PLUGIN_DESCRIPTOR = 'com.sourdaw.harness-tone';
const SCAN_TIMEOUT_MS = 60_000;
/** The size `crates/sourdaw-harness-tone/src/gui.rs` states for its editor. */
const HARNESS_EDITOR_SIZE = { width: 640, height: 360 };
const HARNESS_INSTANCE_ID = 'package-smoke-editor';
const EMBEDDING_TIMEOUT_MS = 5_000;

function findHarnessPlugin(result: unknown): { id: string; path: string } {
    assert(
        result !== null && typeof result === 'object' && 'plugins' in result && Array.isArray(result.plugins),
        'scan_plugins returned no plugin list'
    );
    const plugins: unknown[] = result.plugins;
    const plugin = plugins.find(
        (entry): entry is Record<'descriptor_id', unknown> =>
            entry !== null &&
            typeof entry === 'object' &&
            'descriptor_id' in entry &&
            entry.descriptor_id === PLUGIN_DESCRIPTOR
    );
    assert(plugin !== undefined, `scan_plugins did not return ${PLUGIN_DESCRIPTOR}: ${JSON.stringify(result)}`);
    assert('format' in plugin && plugin.format === 'clap', 'scan_plugins did not identify the fixture as CLAP');
    assert(
        'path' in plugin && typeof plugin.path === 'string',
        'scan_plugins did not return a path for the harness plugin'
    );
    assert('id' in plugin && typeof plugin.id === 'string', 'scan_plugins did not return an id for the harness plugin');
    return { id: plugin.id, path: plugin.path };
}

export async function verifyNativePluginScan(page: Page, pluginPath: string): Promise<string> {
    const scanRoot = dirname(pluginPath);
    const authorized = await step('authorize the fixture folder through native IPC', () =>
        page.evaluate((root) => {
            const bridge = (window as DesktopWindow).sourdaw;
            if (bridge === undefined) {
                throw new Error('Sourdaw desktop bridge is not available');
            }
            return bridge.invoke('is_scan_path_authorized', [root]);
        }, scanRoot)
    );
    assert.equal(authorized, true, `the native addon did not authorize ${scanRoot}`);
    const scan = await step(
        'scan the real CLAP fixture with the packaged helper',
        () =>
            page.evaluate((root) => {
                const bridge = (window as DesktopWindow).sourdaw;
                if (bridge === undefined) {
                    throw new Error('Sourdaw desktop bridge is not available');
                }
                return bridge.invoke('scan_plugins', [[root], false]);
            }, scanRoot),
        SCAN_TIMEOUT_MS
    );
    const { id, path: actual } = findHarnessPlugin(scan);
    const expected = await realpath(pluginPath);
    // Rust canonicalization returns a verbatim namespace path on Windows.
    assert(
        actual === expected || actual === toNamespacedPath(expected),
        'scan_plugins must return the installed fixture'
    );
    return id;
}

function invokeNative(page: Page, command: string, args: string[]): Promise<unknown> {
    return step(`invoke ${command} through native IPC`, () =>
        page.evaluate(
            (request) => {
                const bridge = (window as DesktopWindow).sourdaw;
                if (bridge === undefined) {
                    throw new Error('Sourdaw desktop bridge is not available');
                }
                return bridge.invoke(request.command, request.args);
            },
            { command, args }
        )
    );
}

/**
 * The `NAME=value` entries the harness printed from inside process `pid`, in the
 * lines `crates/sourdaw-harness-tone/src/report.rs` writes.
 */
export function harnessEnvironment(output: string, pid: number): string[] {
    const prefix = `[harness-tone] process ${String(pid)} has `;
    return output
        .split('\n')
        .filter((line) => line.startsWith(prefix))
        .map((line) => line.slice(prefix.length));
}

/** Whether the harness reported that the X server holds its window inside the host's. */
export function confirmsHarnessEmbedding(output: string): boolean {
    return /^\[harness-tone\] editor embedded in parent 0x[0-9a-f]+$/mu.test(output);
}

/** Runs `cleanUp` after `work` either way. When both fail, the failure of `work` is the one thrown. */
export async function runThenCleanUp(work: () => Promise<void>, cleanUp: () => void | Promise<void>): Promise<void> {
    try {
        await work();
    } catch (error) {
        try {
            await cleanUp();
        } catch (cleanUpError) {
            console.error('Cleaning up after that failure also failed', cleanUpError);
        }
        throw error;
    }
    await cleanUp();
}

async function unloadHarnessPlugin(page: Page): Promise<void> {
    const reply = await invokeNative(page, 'unload_plugin', [HARNESS_INSTANCE_ID]);
    assert(
        reply !== null && typeof reply === 'object' && 'errors' in reply && Array.isArray(reply.errors),
        'unload_plugin returned no error list'
    );
    assert.deepEqual(reply.errors, [], 'unload_plugin could not release the harness plugin');
}

/** stderr arrives after the command's answer, so the line is waited for. */
async function awaitHarnessEmbedding(output: () => string): Promise<void> {
    await step('confirm the harness editor embedded', async (startedAt) => {
        while (!confirmsHarnessEmbedding(output())) {
            assert(
                Date.now() - startedAt < EMBEDDING_TIMEOUT_MS,
                'embedding was never confirmed: the harness did not report a window inside the host window'
            );
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    });
}

/** `open_plugin_gui` succeeds without `set_parent`, so only the harness's own report proves embedding. */
export async function verifyNativePluginEditor(page: Page, pluginId: string, output: () => string): Promise<void> {
    await invokeNative(page, 'load_plugin', [pluginId, HARNESS_INSTANCE_ID]);
    await runThenCleanUp(
        async () => {
            const editor = await invokeNative(page, 'open_plugin_gui', [HARNESS_INSTANCE_ID]);
            assert(
                editor !== null && typeof editor === 'object' && !Array.isArray(editor),
                `open_plugin_gui answered ${JSON.stringify(editor)} instead of the harness editor`
            );
            const { window_label: windowLabel, ...editorFields } = editor as Record<string, unknown>;
            assert(
                typeof windowLabel === 'string' && windowLabel !== '',
                'open_plugin_gui did not name the window it opened'
            );
            assert.deepEqual(
                editorFields,
                { has_gui: true, is_open: true, ...HARNESS_EDITOR_SIZE },
                'open_plugin_gui did not answer with the harness editor'
            );
            await awaitHarnessEmbedding(output);
        },
        () =>
            runThenCleanUp(
                async () => {
                    await invokeNative(page, 'close_plugin_gui', [HARNESS_INSTANCE_ID]);
                },
                () => unloadHarnessPlugin(page)
            )
    );
}

/** That the answer to opening an editor was a refusal giving `reason`. */
export function verifyEditorRefusal(outcome: { reply: unknown } | { error: unknown }, reason: string): void {
    assert(
        'error' in outcome,
        `open_plugin_gui answered ${JSON.stringify('reply' in outcome ? outcome.reply : undefined)} instead of refusing with "${reason}"`
    );
    const message = String(outcome.error);
    assert(message.includes(reason), `open_plugin_gui failed without saying "${reason}": ${message}`);
}

export async function verifyNativePluginEditorRefused(page: Page, pluginId: string, reason: string): Promise<void> {
    await invokeNative(page, 'load_plugin', [pluginId, HARNESS_INSTANCE_ID]);
    await runThenCleanUp(
        async () => {
            const outcome = await invokeNative(page, 'open_plugin_gui', [HARNESS_INSTANCE_ID]).then(
                (reply) => ({ reply }),
                (error: unknown) => ({ error })
            );
            verifyEditorRefusal(outcome, reason);
        },
        () => unloadHarnessPlugin(page)
    );
}
