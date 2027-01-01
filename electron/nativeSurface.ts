import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

import { app, ipcMain, screen, type BrowserWindow } from 'electron';

import { registerScanCommand } from './appIpc.js';
import { EVENT_CHANNEL, STREAM_CHANNEL } from './channels.js';
import { APPLY_GRAPH_COMMANDS, EXPOSED_COMMANDS, RETIRE_NATIVE_ENGINE, SCAN_PLUGINS } from './commands.js';
import { createScopedNativeAddon } from './createScopedNativeAddon.js';
import { createCommandStream, createEventForwarder, type EventForwarder } from './events.js';
import {
    formatNativeAddonLoadError,
    loadNativeAddon,
    resolveNativeAddonPath,
    resolveScanHelperPath,
    type NativeAddon,
    type NativeHost,
} from './native.js';
import { forwardNativeEvent } from './nativeEventRouter.js';
import { pluginEditorEmbeddingRefusal } from './pluginEditorEmbedding.js';
import { createEditorWindow } from './pluginEditorWindow.js';
import { registerPluginWindowHost, type EditorWindow, type PluginWindowHost } from './pluginGui.js';
import { registerCommandRouter, type CommandSettlement } from './router.js';
import { publishScanWorkerLaunch, SCAN_WORKER_COMMAND_ENV, scanWorkerLaunchEnvironment } from './scanWorker.js';
import { createUtilityScanSupervisor } from './utilityScanSupervisor.js';
import { registerVoiceDictation } from './voiceDictation.js';

import type { createHostedPluginDocument } from './hostedPluginDocument.js';
import type { WaylandStay } from './linuxDisplayServer.js';
import type { PluginCommandAdmission } from './pluginCommandAdmission.js';
import type { PowerSaveController } from './powerSave.js';
import type { resolveRuntimeScope } from './runtimeScope.js';
import type { ScanSupervisor } from './scan.js';

/**
 * The repository root when running unpackaged, matching `resolveContentRoots`:
 * this module compiles into the compiled shell output directory, so the root is
 * two levels up.
 */
const repoRoot = (): string => resolve(dirname(import.meta.dirname), '..');

const nativeAddonPath = (): string =>
    resolveNativeAddonPath({
        env: process.env,
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        repoRoot: repoRoot(),
    });

const scanHelperPath = (): string =>
    resolveScanHelperPath({
        env: process.env,
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        repoRoot: repoRoot(),
        platform: process.platform,
    });

const liveMainWindow = (getMainWindow: () => BrowserWindow | undefined): BrowserWindow | undefined => {
    const window = getMainWindow();
    return window !== undefined && !window.isDestroyed() ? window : undefined;
};

/**
 * The scale of the display a plugin editor window is on.
 *
 * The editor's own window when there is one, because an editor dragged to a
 * display of a different density has to be told; the DAW window otherwise,
 * which is where an editor is about to open, since an editor sized against the
 * primary display's scale is the wrong size on every other one.
 */
const editorWindowScaleFactor = (
    editor: EditorWindow | undefined,
    getMainWindow: () => BrowserWindow | undefined
): number => {
    const daw = liveMainWindow(getMainWindow);
    const bounds = editor?.getBounds() ?? daw?.getBounds();
    if (bounds === undefined) {
        return screen.getPrimaryDisplay().scaleFactor;
    }
    return screen.getDisplayMatching(bounds).scaleFactor;
};

/**
 * Power-save policy, by command name only. There is no dedicated engine
 * start command: `apply_graph_commands` is its lazy bootstrap, and a
 * batch it fulfilled means a running engine with a live audio stream —
 * playback, recording, and monitored idle all enter through it. A
 * fulfilled `retire_native_engine` is the shell-visible moment that
 * stream is gone. One that answered `rendering` (the engine came back
 * between a stall reading and the command) still releases:
 * the next fulfilled batch re-acquires, and erring toward sleep on that
 * rare recovery path is the safe direction.
 */
const observeSettlement =
    (powerSave: PowerSaveController) =>
    (command: string, settlement: CommandSettlement): void => {
        if (settlement !== 'fulfilled') {
            return;
        }
        if (command === APPLY_GRAPH_COMMANDS) {
            powerSave.audioActivityStarted();
        }
        if (command === RETIRE_NATIVE_ENGINE) {
            powerSave.audioActivityEnded();
        }
    };

const loadNativeSurface = (
    addonPath: string,
    runtimeScope: ReturnType<typeof resolveRuntimeScope>,
    events: EventForwarder,
    rendererTarget: () => BrowserWindow['webContents'] | undefined
): { readonly nativeAddon: NativeAddon | undefined; readonly nativeHost: NativeHost | undefined } => {
    let nativeAddon: NativeAddon | undefined;
    try {
        const addon = loadNativeAddon({ path: addonPath, load: createRequire(import.meta.url) });
        nativeAddon = addon;
        return {
            nativeAddon,
            nativeHost: createScopedNativeAddon({
                addon,
                scope: runtimeScope,
                onEvent: (event, payload) => forwardNativeEvent(event, payload, events, rendererTarget),
                requireExportState: true,
            }),
        };
    } catch (error) {
        if (runtimeScope !== undefined) {
            throw error;
        }
        console.error(formatNativeAddonLoadError({ addonPath, error, isPackaged: app.isPackaged }));
        return { nativeAddon, nativeHost: undefined };
    }
};

const registerSurfacePluginWindowHost = (
    nativeHost: NativeHost | undefined,
    getMainWindow: () => BrowserWindow | undefined,
    waylandStay: WaylandStay | undefined
): PluginWindowHost | undefined => {
    if (nativeHost === undefined) {
        return undefined;
    }
    return registerPluginWindowHost(nativeHost, {
        createWindow: createEditorWindow,
        editorEmbeddingRefusal: () =>
            pluginEditorEmbeddingRefusal(
                process.platform,
                app.commandLine.getSwitchValue('ozone-platform'),
                waylandStay
            ),
        getParentWindow: () => liveMainWindow(getMainWindow),
        getScaleFactor: (editor) => editorWindowScaleFactor(editor, getMainWindow),
        // A display added, removed, or rescaled changes the density under
        // every open editor at once, and none of them moved.
        watchDisplayChanges: (onChanged) => {
            screen.on('display-metrics-changed', onChanged);
        },
    });
};

export type StartNativeSurfaceInput = {
    readonly runtimeScope: ReturnType<typeof resolveRuntimeScope>;
    readonly waylandStay: WaylandStay | undefined;
    readonly isAllowedFrameUrl: (url: string | undefined) => boolean;
    readonly rendererTarget: () => BrowserWindow['webContents'] | undefined;
    readonly pluginCommandAdmission: PluginCommandAdmission;
    readonly powerSave: PowerSaveController;
    readonly hostedPluginDocument: ReturnType<typeof createHostedPluginDocument>;
    readonly getMainWindow: () => BrowserWindow | undefined;
};

export type NativeSurface = {
    readonly nativeHost: NativeHost | undefined;
    readonly nativeAddon: NativeAddon | undefined;
    readonly scanSupervisor: ScanSupervisor | undefined;
    readonly pluginWindowHost: PluginWindowHost | undefined;
};

/**
 * Build the native host and wire everything that depends on it.
 *
 * A missing or unloadable addon is reported and survived rather than fatal. The
 * renderer runs its browser path today, so refusing to start would turn a build
 * step into an outage for a window that does not need the addon yet.
 */
export const startNativeSurface = (input: StartNativeSurfaceInput): NativeSurface => {
    const {
        runtimeScope,
        waylandStay,
        isAllowedFrameUrl,
        rendererTarget,
        pluginCommandAdmission,
        powerSave,
        hostedPluginDocument,
        getMainWindow,
    } = input;

    const events = createEventForwarder({
        target: rendererTarget,
        schedule: queueMicrotask,
        channel: EVENT_CHANNEL,
    });

    // Published before nativeHost is built, so it is in place before either
    // scanning call that can follow: the batch scan through the forked
    // supervisor and the targeted rescan `load_plugin` runs directly on this
    // host. The addon load itself does not depend on it.
    const helperPath = scanHelperPath();
    publishScanWorkerLaunch(process.env, helperPath);
    const scanWorkerCommand = scanWorkerLaunchEnvironment(helperPath)[SCAN_WORKER_COMMAND_ENV];

    const addonPath = nativeAddonPath();
    const { nativeAddon, nativeHost } = loadNativeSurface(addonPath, runtimeScope, events, rendererTarget);

    // Registration is unconditional. A known command whose backend is missing
    // must reject through the router's native-host check; leaving the channel
    // unregistered surfaces Electron's own error on every renderer call —
    // once per second for the diagnostics poll.
    registerCommandRouter({
        ipcMain,
        native: () => nativeHost,
        isTrustedFrameUrl: isAllowedFrameUrl,
        createStream: (streamId) => createCommandStream({ streamId, target: rendererTarget, channel: STREAM_CHANNEL }),
        acceptsCommand: pluginCommandAdmission.acceptsCommand,
        captureHostedDocument: hostedPluginDocument.capture,
        observeSettlement: observeSettlement(powerSave),
        // Every exposed command except the one whose backend is another
        // process. Its channel is registered by `registerScanCommand`, so the
        // renderer-visible surface is identical either way.
        commands: EXPOSED_COMMANDS.filter((command) => command !== SCAN_PLUGINS),
    });

    registerVoiceDictation({ ipcMain, native: () => nativeHost, isTrustedFrameUrl: isAllowedFrameUrl });

    const scanSupervisor = createUtilityScanSupervisor({
        addonPath,
        scanWorkerCommand,
        runtimeScopeEnv: runtimeScope?.environment,
    });
    registerScanCommand({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        supervisor: scanSupervisor,
        acceptsCommand: pluginCommandAdmission.acceptsCommand,
    });

    const pluginWindowHost = registerSurfacePluginWindowHost(nativeHost, getMainWindow, waylandStay);
    return { nativeHost, nativeAddon, scanSupervisor, pluginWindowHost };
};
