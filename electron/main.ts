/**
 * Electron main process.
 *
 * The shell hosts the unmodified web build and also carries the native surface:
 * a preload bridge, one `ipcMain` handler per exposed command backed by the
 * `sourdaw-native` addon, the event path, plugin scanning in its own process,
 * and an explicit quit cascade.
 *
 * The renderer answers from the `window.sourdaw` bridge this shell's preload
 * publishes, so under Electron it takes its native paths through the surface
 * below.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { BaseWindow, BrowserWindow, app, dialog, Menu, powerSaveBlocker, screen } from 'electron';

import {
    registerAppUpdateChannels,
    registerDetachedPanelChannels,
    registerDiagnosticReportChannels,
    registerDialogChannels,
    registerNativeMenuChannels,
    registerPathChannels,
    registerPluginFolderChannels,
    registerSafeStartChannels,
    registerSystemChannels,
    registerWindowControlChannels,
} from './appIpc.js';
import {
    createApplicationMenuTemplate,
    type NativeMenuIntent,
    type NativeTextEditTarget,
} from './applicationMenu.js';
import {
    NATIVE_MENU_ACTION_CHANNEL,
    RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL,
    RENDERER_SESSION_QUIESCE_CHANNEL,
} from './channels.js';
import { createDetachedPanelBoundsStore } from './detachedPanelBounds.js';
import { createDetachedPanelWindowManager, type DetachedPanelWindowManager } from './detachedPanelWindows.js';
import { createDiagnosticLogBuffer } from './diagnosticLog.js';
import { createExternalFileOpenCoordinator } from './externalFileOpen.js';
import { createHostedPluginDocument } from './hostedPluginDocument.js';
import { createMainWindow } from './mainWindow.js';
import { createQuiesceApprovedMainWindow } from './mainWindowQuiescence.js';
import { destroyCrashedMainWindow } from './mainWindowTeardown.js';
import { createNativeMenuActionDispatcher } from './nativeMenuActionDispatcher.js';
import { createNativeMenuProjectStateController } from './nativeMenuProjectState.js';
import { startNativeSurface as createNativeSurface } from './nativeSurface.js';
import { createPluginCommandAdmission } from './pluginCommandAdmission.js';
import { createPowerSaveController } from './powerSave.js';
import { APP_TITLE } from './protocol.js';
import { createRendererCrashRecovery } from './rendererCrashRecovery.js';
import { createRendererSessionLifecycle } from './rendererSessionLifecycle.js';
import { createRendererSessionQuiescer } from './rendererSessionQuiescer.js';
import { activateRendererWindow } from './rendererWindowActivation.js';
import { createProductionShellComposition } from './shellComposition.js';
import { startShellReady } from './shellReadyStartup.js';
import { startShellStartup } from './shellStartup.js';
import { runBeforeQuitCascade, type ShutdownOutcome } from './shutdown.js';
import { systemTimers } from './timers.js';
import { createWindowCloseCoordinator } from './windowCloseCoordinator.js';
import { askToSaveBeforeClose } from './windowCloseDialog.js';

import type { NativeAddon, NativeHost } from './native.js';
import type { PluginWindowHost } from './pluginGui.js';
import type { ScanSupervisor } from './scan.js';

let mainWindow: BrowserWindow | undefined;
let nativeHost: NativeHost | undefined;
let diagnosticLog: ReturnType<typeof createDiagnosticLogBuffer> | undefined;
let detachedPanelWindows: DetachedPanelWindowManager | undefined;

const ensureDetachedPanelWindows = (): DetachedPanelWindowManager => {
    if (detachedPanelWindows === undefined) {
        const getPath: unknown = Reflect.get(app, 'getPath');
        const userDataDir = typeof getPath === 'function' ? String(Reflect.apply(getPath, app, ['userData'])) : '';
        detachedPanelWindows = createDetachedPanelWindowManager({
            getDisplays: () =>
                typeof Reflect.get(screen, 'getAllDisplays') === 'function' ? screen.getAllDisplays() : [],
            boundsStore: createDetachedPanelBoundsStore({
                filePath: userDataDir.length > 0 ? join(userDataDir, 'detached-panel-bounds.json') : '',
            }),
        });
    }
    return detachedPanelWindows;
};

const isNativeTextEditTarget = (candidate: unknown): candidate is NativeTextEditTarget =>
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof Reflect.get(candidate, 'undo') === 'function' &&
    typeof Reflect.get(candidate, 'redo') === 'function' &&
    typeof Reflect.get(candidate, 'cut') === 'function' &&
    typeof Reflect.get(candidate, 'copy') === 'function' &&
    typeof Reflect.get(candidate, 'paste') === 'function' &&
    typeof Reflect.get(candidate, 'selectAll') === 'function';

const focusMainWindow = (): void => {
    const window = mainWindow;
    if (window === undefined || window.isDestroyed()) {
        return;
    }
    if (window.isMinimized()) {
        window.restore();
    }
    window.show();
    window.focus();
};

const externalFileOpen = createExternalFileOpenCoordinator({
    getNativeHost: () => nativeHost,
    dispatch: (intent) => nativeMenuActionDispatcher.dispatch(intent),
    focusMainWindow,
    isDefaultApp: Boolean(process.defaultApp),
    logWarn: (message) => {
        console.warn(message);
        diagnosticLog?.record('warn', message);
    },
});

// Registered synchronously before startup awaits so macOS cold-launch open-file
// events arriving prior to ready are buffered rather than dropped.
app.on('open-file', (event, filePath) => {
    event.preventDefault();
    externalFileOpen.enqueuePath(filePath);
});

const {
    runtimeScope,
    waylandStay,
    isPrimaryApplicationInstance,
    entryUrl,
    isDevShell,
    probeExitMs,
    allowedOrigins,
    isAllowedNavigation,
    isAllowedFrameUrl,
} = await startShellStartup();

diagnosticLog = createDiagnosticLogBuffer({ homeDir: homedir() });

let pluginWindowHost: PluginWindowHost | undefined;
let destroyMainWindowAfterEditorsDetach: ((force?: boolean) => Promise<boolean>) | undefined;
let closeSessionQuiescedWindow: BrowserWindow | undefined;
let rendererStartupComplete = false;
let promoteSafeStartOnRendererCrash: (() => void) | undefined;
const rendererSessionLifecycle = createRendererSessionLifecycle();
const hostedPluginDocument = createHostedPluginDocument((windowId, documentId) => {
    const host = nativeHost;
    if (typeof host?.setHostedPluginDocument !== 'function') {
        return false;
    }
    host.setHostedPluginDocument(windowId, documentId);
    return true;
});
const rendererSessionQuiescer = createRendererSessionQuiescer(
    RENDERER_SESSION_QUIESCE_CHANNEL,
    RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL
);

const createAndActivateWindow = (onShiftAtBoot?: () => void): BrowserWindow => {
    // A new renderer session begins here, before anything can load into the
    // window: every retrospective arm the previous renderer left in flight is
    // stale from this moment, so it can never land over its successor's startup
    // disarm.
    nativeHost?.beginRendererSession();
    rendererSessionLifecycle.startWindow();
    closeSessionQuiescedWindow = undefined;
    const window = createMainWindow({
        windowCloseCoordinator,
        hostedPluginDocument,
        rendererSessionQuiescer,
        rendererSessionLifecycle,
        nativeMenuActionDispatcher,
        getMainWindow: () => mainWindow,
        getNativeHost: () => nativeHost,
        getPluginWindowHost: () => pluginWindowHost,
        getCloseSessionQuiescedWindow: () => closeSessionQuiescedWindow,
        setCloseSessionQuiescedWindow: (next) => {
            closeSessionQuiescedWindow = next;
        },
        getDestroyMainWindowAfterEditorsDetach: () => destroyMainWindowAfterEditorsDetach,
        setDestroyMainWindowAfterEditorsDetach: (destroy) => {
            destroyMainWindowAfterEditorsDetach = destroy;
        },
        isAllowedNavigation,
        isDevShell,
        probeExitMs,
        onShiftAtBoot,
        detachedPanelWindows: ensureDetachedPanelWindows(),
    });
    mainWindow = window;
    hostedPluginDocument.beginWindow(window);
    nativeMenuActionDispatcher.registerWindow(window);
    void window.loadURL(entryUrl);
    return window;
};

const nativeMenuActionDispatcher = createNativeMenuActionDispatcher({
    isMac: process.platform === 'darwin',
    actionChannel: NATIVE_MENU_ACTION_CHANNEL,
    getWindow: () => mainWindow,
    createWindow: createAndActivateWindow,
});

const activateMainWindow = (): void => {
    activateRendererWindow({
        hasLiveWindow: () => mainWindow !== undefined && !mainWindow.isDestroyed(),
        clearPending: () => nativeMenuActionDispatcher.clearPending(),
        createWindow: createAndActivateWindow,
    });
};

if (isPrimaryApplicationInstance) {
    externalFileOpen.enqueueArgv(process.argv, process.cwd());

    app.on('second-instance', (_event, commandLine, workingDirectory) => {
        if (Array.isArray(commandLine)) {
            externalFileOpen.enqueueArgv(
                commandLine,
                typeof workingDirectory === 'string' && workingDirectory.length > 0 ? workingDirectory : process.cwd()
            );
        }
        // A second process can reach us while the initial process is still waiting
        // for Electron's ready event. That startup owns the first renderer.
        if (!rendererStartupComplete) {
            return;
        }
        const window = mainWindow;
        if (window === undefined || window.isDestroyed()) {
            activateMainWindow();
            return;
        }
        focusMainWindow();
    });
}

let shellComposition: ReturnType<typeof createProductionShellComposition<ReturnType<typeof Menu.buildFromTemplate>>>;

const nativeMenuAction = (intent: NativeMenuIntent): void => {
    shellComposition.sendMenuIntent(intent);
};

const rebuildMacApplicationMenu = (
    recentProjects: readonly { readonly key: string; readonly name: string }[] = []
): void => {
    if (process.platform !== 'darwin') {
        return;
    }
    shellComposition.installMenu(
        createApplicationMenuTemplate({ appName: APP_TITLE, send: nativeMenuAction, recentProjects })
    );
};

const windowCloseCoordinator = createWindowCloseCoordinator({
    ask: (title, context) => askToSaveBeforeClose({ window: mainWindow, dialog, title, recording: context?.recording }),
    send: (operation, requestId, expected) =>
        nativeMenuAction({
            action: operation === 'save' ? 'project:save' : 'project:discard',
            requestId,
            projectKey: expected.projectKey,
            revision: expected.revision,
        }),
    onApprovalRevoked: () => {
        closeSessionQuiescedWindow = undefined;
        rendererSessionQuiescer.cancel();
        rendererSessionLifecycle.cancelTeardown();
    },
});

const nativeMenuProjectStateController = createNativeMenuProjectStateController({
    updateCloseState: (state) => windowCloseCoordinator.updateProject(state),
    getWindow: () => mainWindow,
    rebuildApplicationMenu: rebuildMacApplicationMenu,
});

const quiesceApprovedMainWindow = createQuiesceApprovedMainWindow({
    getWindow: () => mainWindow,
    getDestroyAfterEditorsDetach: () => destroyMainWindowAfterEditorsDetach,
    rendererSessionQuiescer,
    rendererSessionLifecycle,
    windowCloseCoordinator,
    clearCurrentWindow: () => {
        mainWindow = undefined;
    },
});

/**
 * The live renderer, for the event and stream paths.
 *
 * Read through a function rather than captured, because the window is replaced
 * on a renderer crash. A captured `webContents` would keep pushing events at
 * the dead one, so a recovered session would come back with no MIDI, no
 * dictation and no plugin latency updates — silently, since every one of those
 * is fire and forget.
 */
const rendererTarget = (): BrowserWindow['webContents'] | undefined =>
    mainWindow !== undefined && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined;

let nativeAddon: NativeAddon | undefined;
let scanSupervisor: ScanSupervisor | undefined;
const pluginCommandAdmission = createPluginCommandAdmission();

/** The shell's hold on the machine's wakefulness while its audio is live. */
const powerSave = createPowerSaveController({ blocker: powerSaveBlocker });

shellComposition = createProductionShellComposition({
    isMac: process.platform === 'darwin',
    buildMenu: (template) => Menu.buildFromTemplate(template),
    setMenu: (menu) => Menu.setApplicationMenu(menu),
    getMainWindow: () => mainWindow,
    getFocusedWindow: () => BaseWindow.getFocusedWindow(),
    isDetachedPanelWindow: (window) => detachedPanelWindows?.isDetachedWindow(window) ?? false,
    getDetachedPanelTarget: (window) => {
        const wc = detachedPanelWindows?.getDetachedWebContents(window);
        return isNativeTextEditTarget(wc) ? wc : undefined;
    },
    sendToFirstResponder: (action) => Menu.sendActionToFirstResponder(action),
    menuDispatcher: nativeMenuActionDispatcher,
    runShutdown: (): Promise<ShutdownOutcome> =>
        runBeforeQuitCascade({
            refusePluginCommands: () => pluginCommandAdmission.refusePluginCommands(),
            releasePowerSave: powerSave.audioActivityEnded,
            disposeScanSupervisor: () => scanSupervisor?.dispose(),
            host: nativeHost,
            timers: systemTimers,
        }),
    closeCoordinator: windowCloseCoordinator,
    quit: {
        exit: (code) => app.exit(code),
        report: (outcome) => {
            if (outcome.status !== 'completed') {
                const message = `[shell] shutdown ${outcome.status}: ${JSON.stringify(outcome)}`;
                console.error(message);
                diagnosticLog.record('error', message);
            }
        },
        quiesceBeforeQuit: quiesceApprovedMainWindow,
        timers: systemTimers,
    },
    lifecycle: rendererSessionLifecycle,
});

const startNativeSurface = (): void => {
    const surface = createNativeSurface({
        runtimeScope,
        waylandStay,
        isAllowedFrameUrl,
        rendererTarget,
        pluginCommandAdmission,
        powerSave,
        hostedPluginDocument,
        getMainWindow: () => mainWindow,
    });
    nativeHost = surface.nativeHost;
    nativeAddon = surface.nativeAddon;
    scanSupervisor = surface.scanSupervisor;
    pluginWindowHost = surface.pluginWindowHost;
};

if (isPrimaryApplicationInstance) {
    const startup = startShellReady({
        getMainWindow: () => mainWindow,
        getNativeHost: () => nativeHost,
        getNativeAddon: () => nativeAddon,
        allowedOrigins,
        isAllowedFrameUrl,
        rebuildMacApplicationMenu,
        startNativeSurface,
        createAndActivateWindow,
        nativeMenuProjectStateController,
        nativeMenuActionDispatcher,
        windowCloseCoordinator,
        rendererSessionQuiescer,
        markRendererStartupComplete: () => {
            rendererStartupComplete = true;
        },
        registerDialogChannels,
        registerPluginFolderChannels,
        registerPathChannels,
        registerSystemChannels,
        registerWindowControlChannels,
        registerNativeMenuChannels,
        registerSafeStartChannels,
        registerDiagnosticReportChannels,
        registerAppUpdateChannels,
        registerDetachedPanelChannels,
        detachedPanelWindows: ensureDetachedPanelWindows,
        diagnosticLog,
        onSafeStartCrashPromoterReady: (promote) => {
            promoteSafeStartOnRendererCrash = promote;
        },
        onShellReadyForExternalFiles: () => externalFileOpen.markReady(),
    });
    void startup.catch((error: unknown) => {
        const message = `[shell] private runtime startup refused: ${String(error)}`;
        diagnosticLog.record('error', message);
        if (runtimeScope === undefined) {
            throw error;
        }
        console.error(message);
        app.exit(1);
    });
}

/**
 * Quit is explicit.
 *
 * Rust drop order is load bearing and Node does not reliably run destructors at
 * process exit, so the cascade is called rather than waited for. The deadline
 * is what keeps a third-party plugin editor from wedging quit: past it the
 * shell exits anyway, because a musician who cannot close the app will kill it,
 * and that is strictly worse.
 */
app.on('before-quit', shellComposition.beforeQuit);

/**
 * Recreate budget for a crashing renderer.
 *
 * A renderer crash must not take the session's window with it: recreating it
 * costs the user a reload, leaving a dead window costs them the app. But a
 * crash that reproduces on load — a bad build, a GPU driver fault, a corrupt
 * project restored on startup — turns an unconditional recreate into a spin
 * that burns the machine and never lets the user read the failure. So the
 * shell recreates a bounded number of times inside a rolling window and then
 * stops and says why.
 */
const MAX_RECREATES = 3;
const RECREATE_WINDOW_MS = 60_000;
const rendererCrashRecovery = createRendererCrashRecovery({
    shouldRecreate: shellComposition.shouldRecreateAfterCrash,
    createReplacement: createAndActivateWindow,
    clearPending: (window) => nativeMenuActionDispatcher.clearPending(window),
    recoverPending: (crashed, replacement) => nativeMenuActionDispatcher.recoverPendingWindow(crashed, replacement),
    clearCurrent: () => {
        mainWindow = undefined;
    },
    clearForNoWindow: () => {
        windowCloseCoordinator.clearForNoWindow();
        mainWindow = undefined;
    },
    now: () => Date.now(),
    maxRecreates: MAX_RECREATES,
    recreateWindowMs: RECREATE_WINDOW_MS,
});

app.on('render-process-gone', (_event, contents, details) => {
    const goneMessage = `[shell] render process gone: ${details.reason} (exitCode ${details.exitCode})`;
    console.error(goneMessage);
    diagnosticLog.record(details.reason === 'clean-exit' ? 'warn' : 'error', goneMessage);
    if (details.reason === 'clean-exit') {
        return;
    }

    const crashedWindow = BrowserWindow.fromWebContents(contents);
    // Only the session window is recreated. A crashed webview belonging to
    // something else must not resurrect itself as the main window.
    if (crashedWindow !== mainWindow) {
        return;
    }

    detachedPanelWindows?.closeAll();
    promoteSafeStartOnRendererCrash?.();

    // Captured before the replacement window rebinds teardown to itself:
    // destroying the new window after a crash would leave the dead parent —
    // and every editor parented to it — on the CloseImmediately path.
    const destroyCrashed = destroyMainWindowAfterEditorsDetach;
    const destroyCrashedWindow = (): void => {
        if (crashedWindow === null) {
            return;
        }
        destroyCrashedMainWindow(crashedWindow, destroyCrashed);
    };

    rendererCrashRecovery.recover(crashedWindow, destroyCrashedWindow, () => {
        const repeatedMessage = '[shell] renderer crashed repeatedly, not recreating';
        console.error(repeatedMessage);
        diagnosticLog.record('error', repeatedMessage);
        // Deliberately ends with no window. `showErrorBox` is modal, so the
        // user reads the reason first; afterwards `window-all-closed` quits on
        // Windows and Linux, and on macOS the app sits windowless, which is
        // that platform's normal state. Either way the loop is over.
        dialog.showErrorBox(
            'Sourdaw stopped responding',
            `The window crashed repeatedly (last reason: ${details.reason}). Sourdaw has stopped reopening it to avoid a crash loop. Quit and reopen the app; if it keeps happening, the log from this run is the place to start.`
        );
    });
});

// A GPU or utility process can die without the session being lost. Record it
// and stay up: killing the app here would throw away unsaved work over a
// process the app can do without.
app.on('child-process-gone', (_event, details) => {
    const message = `[shell] child process gone: type=${details.type} reason=${details.reason} name=${details.name ?? 'unknown'}`;
    console.error(message);
    diagnosticLog.record('error', message);
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    activateMainWindow();
});
