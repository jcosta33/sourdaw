import assert from 'node:assert/strict';

import { type Page } from 'playwright';

import { step, type DesktopWindow } from './packagedAppSession.ts';

/** The size `crates/sourdaw-harness-tone/src/gui.rs` states for its editor. */
const HARNESS_EDITOR_SIZE = { width: 640, height: 360 };
const HARNESS_INSTANCE_ID = 'package-smoke-editor';
const EMBEDDING_TIMEOUT_MS = 5_000;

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

/** Whether the harness reported that the X server holds its window inside the host's. */
export function confirmsHarnessEmbedding(output: string): boolean {
    return /^\[harness-tone\] editor embedded in parent 0x[0-9a-f]+$/mu.test(output);
}

/** Runs `cleanUp` after `work` either way. When both fail, the failure of `work` is the one thrown. */
export async function runThenCleanUp(work: () => Promise<void>, cleanUp: () => Promise<void>): Promise<void> {
    try {
        await work();
    } catch (error) {
        await cleanUp().catch((cleanUpError: unknown) => {
            console.error('Cleaning up after that failure also failed', cleanUpError);
        });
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
            assert.deepEqual(
                editor,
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
