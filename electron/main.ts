/**
 * Electron main process (REQ-001, REQ-004, REQ-006, REQ-007, REQ-012).
 *
 * The shell hosts the unmodified web build and now also carries the native
 * surface: a preload bridge, one `ipcMain` handler per exposed command backed
 * by the `sourdaw-native` addon, the event path, plugin scanning in its own
 * process, and an explicit quit cascade.
 *
 * The renderer's desktop seam (`src/utils/desktopBridge.ts`) answers from the
 * `window.sourdaw` bridge this shell's preload publishes, so under Electron
 * the renderer takes its native paths through the surface below.
 */
import { createRequire } from 'node:module';
import { totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
    app,
    BaseWindow,
    BrowserWindow,
    dialog,
    ipcMain,
    Menu,
    powerSaveBlocker,
    screen,
    session,
    shell,
    utilityProcess,
} from 'electron';

import {
    registerDialogChannels,
    registerPathChannels,
    registerPluginFolderChannels,
    registerSystemChannels,
    registerScanCommand,
    registerNativeMenuChannels,
    registerWindowControlChannels,
} from './appIpc.js';
import { createApplicationMenuTemplate, type NativeMenuIntent } from './applicationMenu.js';
import {
    EVENT_CHANNEL,
    NATIVE_MENU_ACTION_CHANNEL,
    RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL,
    RENDERER_SESSION_QUIESCE_CHANNEL,
    STREAM_CHANNEL,
    WINDOW_MAXIMIZED_CHANGED_CHANNEL,
} from './channels.js';
import { APPLY_GRAPH_COMMANDS, EXPOSED_COMMANDS, RETIRE_NATIVE_ENGINE, SCAN_PLUGINS } from './commands.js';
import { createScopedNativeAddon } from './createScopedNativeAddon.js';
import { createCommandStream, createEventForwarder } from './events.js';
import { createHostedPluginDocument } from './hostedPluginDocument.js';
import {
    bindMainWindowOwnerTeardown,
    destroyCrashedMainWindow,
    isApprovedRendererTerminal,
    notifyCurrentWindowDestroying,
} from './mainWindowTeardown.js';
import {
    formatNativeAddonLoadError,
    loadNativeAddon,
    readGpuMemoryBudget,
    resolveNativeAddonPath,
    resolveScanHelperPath,
    type NativeAddon,
    type NativeHost,
} from './native.js';
import { forwardNativeEvent } from './nativeEventRouter.js';
import { createNativeMenuActionDispatcher } from './nativeMenuActionDispatcher.js';
import { createNativeMenuProjectStateController } from './nativeMenuProjectState.js';
import { PACKAGED_RUNTIME_MARKER } from './packagedRuntimeVersion.js';
import { createPluginCommandAdmission } from './pluginCommandAdmission.js';
import { createEditorWindow } from './pluginEditorWindow.js';
import { registerPluginWindowHost, type EditorWindow, type PluginWindowHost } from './pluginGui.js';
import { createPowerSaveController } from './powerSave.js';
import {
    APP_ENTRY_URL,
    APP_ORIGIN,
    APP_TITLE,
    handleAppProtocol,
    registerAppScheme,
    resolveContentRoots,
} from './protocol.js';
import { createRendererCrashRecovery } from './rendererCrashRecovery.js';
import { createRendererSessionLifecycle, isRendererReplacingNavigation } from './rendererSessionLifecycle.js';
import { completeMacCloseAfterSessionQuiesce, createRendererSessionQuiescer } from './rendererSessionQuiescer.js';
import { activateRendererWindow } from './rendererWindowActivation.js';
import { registerCommandRouter } from './router.js';
import { resolveRuntimeScope } from './runtimeScope.js';
import { createScanSupervisor, type ScanSupervisor } from './scan.js';
import { publishScanWorkerLaunch, SCAN_WORKER_COMMAND_ENV, scanWorkerLaunchEnvironment } from './scanWorker.js';
import {
    applyPermissionPolicy,
    buildScanWorkerEnv,
    decideWindowOpen,
    DEV_SERVER_URL_ENV,
    isNavigationAllowed,
    resolveDesktopShellLaunchConfig,
    trustedFrameGuard,
} from './security.js';
import { createProductionShellComposition, requestApprovedWindowClose } from './shellComposition.js';
import { runBeforeQuitCascade, type QuitPreparationOutcome, type ShutdownOutcome } from './shutdown.js';
import { systemTimers } from './timers.js';
import { registerVoiceDictation } from './voiceDictation.js';
import { getWindowChromeOptions } from './windowChrome.js';
import { createWindowCloseCoordinator } from './windowCloseCoordinator.js';
import { askToSaveBeforeClose } from './windowCloseDialog.js';

import type { BrowserWindowConstructorOptions, WebContents } from 'electron';

// Logging must never crash the shell. When stdout or stderr is a closed pipe
// — a packaged app whose parent went away — every console write raises EPIPE,
// and an unhandled stream error becomes an uncaughtException dialog per write.
process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);

// Before anything that can await. Chromium builds its privileged-scheme table
// once, at `ready`; the ESM main entry resumes after `ready` at the first await,
// and a scheme registered then is silently an ordinary opaque scheme.
registerAppScheme();

// Profile selection must precede Chromium's profile lock and every ready callback.
const runtimeScope = resolveRuntimeScope(process.env);
runtimeScope?.configureChromium(app);

// Browser Web Locks coordinate renderer contexts only after Chromium has
// admitted them. The persistent Electron profile needs this earlier native
// admission so a second main process cannot start another renderer/session.
const isPrimaryApplicationInstance = app.requestSingleInstanceLock();
if (!isPrimaryApplicationInstance) {
    app.exit(0);
}

// No `--enable-features=WebAudioConfigurableRenderQuantum`. Nothing in the
// renderer passes `renderSizeHint`, so the flag changes no behaviour today, and
// the Chromium implementation carries an open renderer-memory-safety bug
// (crbug 485292589). Re-add it when the engine actually requests a quantum, or
// drop the idea entirely once Electron ships a Chromium where it is default-on.

/**
 * Dev-shell launch configuration (`SOURDAW_DESKTOP_DEV`, loopback
 * `SOURDAW_DEV_SERVER_URL`, `SOURDAW_DESKTOP_PROBE_EXIT_MS`). Packaged builds
 * ignore all three unconditionally so external env vars cannot bypass fuses,
 * ASAR integrity, `PRODUCTION_CSP`, or origin isolation.
 */
const { isDevShell, devServerUrl, probeExitMs } = resolveDesktopShellLaunchConfig({
    isPackaged: app.isPackaged,
    env: process.env,
});
if (
    isDevShell &&
    process.env[DEV_SERVER_URL_ENV] !== undefined &&
    process.env[DEV_SERVER_URL_ENV] !== '' &&
    devServerUrl === undefined
) {
    console.warn(`[shell] ignored non-loopback or invalid ${DEV_SERVER_URL_ENV}; falling back to ${APP_ENTRY_URL}`);
}

const entryUrl = devServerUrl ?? APP_ENTRY_URL;

/**
 * The origins the shell will stay on. Anything else is off-app: a link in a
 * chat panel, a redirect from a model provider, a crafted `location =`. Those
 * belong in the user's browser, never in a window that holds the session.
 */
const allowedOrigins = (): readonly string[] => {
    const origins = [APP_ORIGIN];
    if (devServerUrl !== undefined) {
        origins.push(new URL(devServerUrl).origin);
    }
    return origins;
};

const isAllowedNavigation = (url: string): boolean => isNavigationAllowed(allowedOrigins(), url);

const isAllowedFrameUrl = trustedFrameGuard(allowedOrigins);

const windowOfSender = (sender: unknown): BrowserWindow | null => {
    if (typeof sender === 'object' && sender !== null) {
        return BrowserWindow.fromWebContents(sender as WebContents);
    }
    return null;
};

let mainWindow: BrowserWindow | undefined;
let pluginWindowHost: PluginWindowHost | undefined;
let destroyMainWindowAfterEditorsDetach: ((force?: boolean) => Promise<boolean>) | undefined;
let closeSessionQuiescedWindow: BrowserWindow | undefined;
let rendererStartupComplete = false;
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

const createAndActivateWindow = (): BrowserWindow => {
    // A new renderer session begins here, before anything can load into the
    // window: every retrospective arm the previous renderer left in flight is
    // stale from this moment, so it can never land over its successor's
    // startup disarm (#4752).
    nativeHost?.beginRendererSession();
    rendererSessionLifecycle.startWindow();
    closeSessionQuiescedWindow = undefined;
    const window = createWindow();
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
    app.on('second-instance', () => {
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
        if (window.isMinimized()) {
            window.restore();
        }
        window.show();
        window.focus();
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
    ask: (title) => askToSaveBeforeClose({ window: mainWindow, dialog, title }),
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

const quiesceApprovedMainWindow = async (): Promise<QuitPreparationOutcome> => {
    const window = mainWindow;
    if (window === undefined || window.isDestroyed()) {
        return 'success';
    }
    let destroyed = false;
    try {
        if (!window.isDestroyed()) {
            const outcome = await rendererSessionQuiescer.request(window);
            if (outcome !== 'success') {
                if (outcome === 'terminal') {
                    return 'terminal';
                }
                if (
                    isApprovedRendererTerminal({
                        owner: window,
                        currentWindow: () => mainWindow,
                        permitsClose: () => windowCloseCoordinator.permitsClose(),
                    })
                ) {
                    return 'success';
                }
                rendererSessionLifecycle.cancelTeardown();
                if (windowCloseCoordinator.permitsClose() && rendererSessionQuiescer.timedOut(window)) {
                    return 'timed-out';
                }
                return 'rejected';
            }
            if (destroyMainWindowAfterEditorsDetach !== undefined) {
                destroyed = await destroyMainWindowAfterEditorsDetach();
            } else {
                if (!windowCloseCoordinator.permitsClose()) {
                    return 'rejected';
                }
                window.hide();
                windowCloseCoordinator.markClosing();
                window.destroy();
                destroyed = true;
            }
        }
        const quiesced = destroyed || window.isDestroyed();
        if (!quiesced) {
            rendererSessionLifecycle.cancelTeardown();
        }
        return quiesced ? 'success' : 'rejected';
    } catch (error) {
        console.error('[shell] failed to quiesce the renderer before shutdown:', error);
        try {
            if (!window.isDestroyed() && windowCloseCoordinator.permitsClose()) {
                window.hide();
                window.destroy();
                destroyed = true;
            }
        } catch (destroyError) {
            console.error('[shell] failed to force renderer teardown before shutdown:', destroyError);
        }
        const quiesced = destroyed || window.isDestroyed();
        if (!quiesced) {
            rendererSessionLifecycle.cancelTeardown();
        }
        return quiesced ? 'success' : 'rejected';
    } finally {
        if ((destroyed || window.isDestroyed()) && mainWindow === window) {
            mainWindow = undefined;
        }
    }
};

const legalDocumentsRoot = (): string => {
    if (app.isPackaged) {
        return join(process.resourcesPath, 'legal');
    }
    return resolve(dirname(import.meta.dirname), '..', 'public', 'legal');
};

const attachWebContentsPolicy = (window: BrowserWindow): void => {
    window.webContents.on('will-navigate', (event, url) => {
        if (!isAllowedNavigation(url)) {
            event.preventDefault();
            console.warn(`[shell] blocked navigation to ${url}`);
        }
    });

    // A DAW window is the session. Nothing gets to open a second one, and an
    // external link goes to the user's browser rather than an Electron window
    // that would inherit this origin.
    window.webContents.setWindowOpenHandler(({ url }) => {
        const decision = decideWindowOpen(url);
        if (decision.legalDocument !== undefined) {
            const legalRoot = legalDocumentsRoot();
            void shell.openPath(join(legalRoot, decision.legalDocument)).then((error) => {
                if (error !== '') {
                    console.warn(`[shell] failed to open legal document: ${error}`);
                }
            });
        } else if (decision.openExternally) {
            void shell.openExternal(url);
        } else {
            console.warn(`[shell] blocked window-open target: ${url}`);
        }
        return { action: decision.action };
    });

    if (isDevShell) {
        window.webContents.on('console-message', (details) => {
            console.log(`[renderer:${details.level}] ${details.message} (${details.sourceId}:${details.lineNumber})`);
        });
        window.webContents.on('did-finish-load', () => {
            void runIsolationProbe(window);
        });
    }
};

const createWindow = (): BrowserWindow => {
    windowCloseCoordinator.resetForWindow();
    const contentRoots = resolveContentRoots();
    const windowOptions: BrowserWindowConstructorOptions = {
        width: 1440,
        height: 900,
        minWidth: 1024,
        minHeight: 600,
        title: APP_TITLE,
        backgroundColor: '#0a0a0a',
        show: false,
        ...getWindowChromeOptions(process.platform),
        webPreferences: {
            // Stated rather than inherited: these three are Electron's defaults
            // today, and each one is load-bearing. A future default change, or
            // a copied config, must not quietly hand the renderer Node.
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            // The audio graph, the transport clock and the meters keep running
            // when the window is behind another app. Chromium's background
            // timer throttling would stall them — unacceptable while recording.
            // The native-engine playhead feed's animation-frame poll is the
            // live automation writer's only steady-state clock — arm itself
            // pumps once more, from `armNativeLiveAutomationWriter.ts`, to
            // prime the first write (`nativeEnginePlayheadFeedState.ts`) — so
            // this option is also what keeps automation moving while the
            // window is hidden.
            backgroundThrottling: false,
            // The bundle from `scripts/buildElectronPreload.ts`, not `tsc`'s
            // `preload.js`. A sandboxed preload is CommonJS and its `require`
            // is a polyfill that resolves nothing relative, so it has to arrive
            // as one self-contained file.
            preload: join(import.meta.dirname, 'preload.cjs'),
        },
    };
    if (process.platform === 'linux') {
        windowOptions.icon = join(contentRoots.distDir, 'icon-transparent.png');
    }
    const window = new BrowserWindow(windowOptions);

    window.once('ready-to-show', () => window.show());
    window.once('closed', () => {
        hostedPluginDocument.endWindow(window);
        rendererSessionQuiescer.finalize(window);
    });
    // The frameless chrome's maximize button mirrors the native state; each
    // window reports its own transitions so a recreated window is wired fresh.
    window.on('maximize', () => window.webContents.send(WINDOW_MAXIMIZED_CHANGED_CHANNEL, true));
    window.on('unmaximize', () => window.webContents.send(WINDOW_MAXIMIZED_CHANGED_CHANNEL, false));
    window.on('close', (event) => {
        if (closeSessionQuiescedWindow === window || windowCloseCoordinator.permitsClose()) {
            if (process.platform === 'darwin' && closeSessionQuiescedWindow !== window) {
                event.preventDefault();
                void completeMacCloseAfterSessionQuiesce({
                    request: () => rendererSessionQuiescer.request(window),
                    shouldProceed: () => windowCloseCoordinator.permitsClose() && !window.isDestroyed(),
                    close: () => {
                        closeSessionQuiescedWindow = window;
                        window.close();
                    },
                    cancel: () => {
                        closeSessionQuiescedWindow = undefined;
                        rendererSessionLifecycle.cancelTeardown();
                    },
                });
                return;
            }
            rendererSessionLifecycle.approveTeardown();
            nativeMenuActionDispatcher.clearPending(window);
            if (destroyMainWindowAfterEditorsDetach === undefined) {
                windowCloseCoordinator.markClosing();
            }
            return;
        }
        requestApprovedWindowClose({
            event,
            requestClose: () => windowCloseCoordinator.requestClose(),
            close: () => {
                if (!window.isDestroyed()) {
                    window.close();
                }
            },
        });
    });
    attachWebContentsPolicy(window);
    // A reload replaces this window's renderer without replacing the window,
    // so the session begun at creation does not cover it. The bump belongs at
    // the commit of the replacing navigation: module evaluation — dynamic
    // imports included — does not hold the load event, so the incoming
    // renderer's startup disarm can settle while the load is still in flight,
    // and an arm the outgoing page left must already be stale when that
    // happens (#4752). Commit is also the first evidence a vetoed navigation
    // cannot produce: `did-start-navigation` fires before the cancellable
    // navigation events and cannot itself be cancelled, so a navigation this
    // shell vetoes at `will-navigate` never reaches `did-navigate` — bumping
    // there stamped a replacement that never happened. The event is inherently
    // main-frame and cross-document: sub-frame completions report through
    // `did-frame-navigate`, same-document ones through `did-navigate-in-page`.
    window.webContents.on('did-navigate', (_event, url, httpResponseCode, httpStatusText) => {
        if (isRendererReplacingNavigation({ url, httpResponseCode, httpStatusText })) {
            hostedPluginDocument.commitDocument(window);
            nativeHost?.beginRendererSession();
        }
    });
    destroyMainWindowAfterEditorsDetach = bindMainWindowOwnerTeardown(
        window,
        pluginWindowHost,
        () => windowCloseCoordinator.permitsClose(),
        () => {
            closeSessionQuiescedWindow = undefined;
            rendererSessionQuiescer.cancel();
            rendererSessionLifecycle.cancelTeardown();
        },
        () => {
            notifyCurrentWindowDestroying({
                isCurrentWindow: () => mainWindow === window,
                notify: () => {
                    windowCloseCoordinator.markClosing();
                },
            });
        },
        () =>
            windowCloseCoordinator.permitsClose() &&
            (process.platform !== 'darwin' || closeSessionQuiescedWindow === window),
        { timers: systemTimers }
    );
    return window;
};

/**
 * Dev-only proof that the origin is cross-origin isolated, carrying the policy
 * headers, and resolving the renderer's root-absolute asset URLs.
 *
 * Read from the renderer, not from the handler that wrote them: a header the
 * browser rejected or a policy Chromium refused to apply would still look
 * correct on the sending side. The asset probes matter because the web build
 * addresses its wasm and its worklet processors as `/wasm/...` and
 * `/audio/worklets/...`, which only resolve on an origin with a path root —
 * under `file://` they would 404 and the audio graph would never start.
 *
 * A 200 is not enough for either asset class. `WebAssembly` streaming refuses
 * anything whose Content-Type is not exactly `application/wasm`, and
 * `audioWorklet.addModule` refuses a response that is not a JavaScript MIME
 * type — a protocol handler that served both as `text/plain` would pass a
 * status check and still leave the DAW with no DSP. So the probe asserts the
 * types and then actually performs both loads, which is the only check that
 * cannot pass while blind to the thing it names.
 */
const runIsolationProbe = async (window: BrowserWindow): Promise<void> => {
    const probe = `(async () => {
        const response = await fetch(location.href, { cache: 'no-store' });
        const probeAsset = async (path) => {
            try {
                const assetResponse = await fetch(path, { cache: 'no-store' });
                return {
                    status: assetResponse.status,
                    contentType: assetResponse.headers.get('content-type'),
                };
            } catch (error) {
                return { status: String(error), contentType: null };
            }
        };
        const compileWasm = async (path) => {
            try {
                await WebAssembly.compileStreaming(fetch(path, { cache: 'no-store' }));
                return 'compiled';
            } catch (error) {
                return String(error);
            }
        };
        const addWorklet = async (path) => {
            let context;
            try {
                context = new OfflineAudioContext({ length: 128, sampleRate: 48000 });
                await context.audioWorklet.addModule(path);
                return 'added';
            } catch (error) {
                return String(error);
            }
        };
        return JSON.stringify({
            url: location.href,
            status: response.status,
            'cross-origin-opener-policy': response.headers.get('cross-origin-opener-policy'),
            'cross-origin-embedder-policy': response.headers.get('cross-origin-embedder-policy'),
            'cross-origin-resource-policy': response.headers.get('cross-origin-resource-policy'),
            'content-security-policy': response.headers.get('content-security-policy'),
            crossOriginIsolated: globalThis.crossOriginIsolated,
            sharedArrayBuffer: typeof SharedArrayBuffer,
            assets: {
                '/wasm/manifest.json': await probeAsset('/wasm/manifest.json'),
                '/wasm/daw-dsp/daw_dsp_bg.wasm': await probeAsset('/wasm/daw-dsp/daw_dsp_bg.wasm'),
                '/audio/worklets/sidechain-compressor-processor.js': await probeAsset('/audio/worklets/sidechain-compressor-processor.js'),
            },
            loads: {
                'WebAssembly.compileStreaming': await compileWasm('/wasm/daw-dsp/daw_dsp_bg.wasm'),
                'audioWorklet.addModule': await addWorklet('/audio/worklets/sidechain-compressor-processor.js'),
            },
        });
    })()`;

    try {
        const result: unknown = await window.webContents.executeJavaScript(probe, true);
        console.log(`[shell] isolation-probe ${String(result)}`);
    } catch (error) {
        console.error(`[shell] isolation-probe failed: ${String(error)}`);
    }

    if (Number.isFinite(probeExitMs) && probeExitMs > 0) {
        setTimeout(() => {
            console.log('[shell] probe-exit reached, quitting');
            app.quit();
        }, probeExitMs);
    }
};

/**
 * The repository root when running unpackaged, matching `resolveContentRoots`:
 * this file compiles into `electron/out/`, so the root is two levels up.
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

let nativeHost: NativeHost | undefined;
let nativeAddon: NativeAddon | undefined;
let scanSupervisor: ScanSupervisor | undefined;
const pluginCommandAdmission = createPluginCommandAdmission();

/**
 * The shell's hold on the machine's wakefulness while its audio is live
 * (#2165). See `observePowerSaveEngineLifecycle` for how activity is derived.
 */
const powerSave = createPowerSaveController({ blocker: powerSaveBlocker });

shellComposition = createProductionShellComposition({
    isMac: process.platform === 'darwin',
    buildMenu: (template) => Menu.buildFromTemplate(template),
    setMenu: (menu) => Menu.setApplicationMenu(menu),
    getMainWindow: () => mainWindow,
    getFocusedWindow: () => BaseWindow.getFocusedWindow(),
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
                console.error(`[shell] shutdown ${outcome.status}: ${JSON.stringify(outcome)}`);
            }
        },
        quiesceBeforeQuit: quiesceApprovedMainWindow,
        timers: systemTimers,
    },
    lifecycle: rendererSessionLifecycle,
});

/**
 * The plugin-scan supervisor, over a real `utilityProcess`.
 *
 * The adapter is here rather than in `scan.ts` so that the supervisor's logic —
 * single-flight, timeout, crash-is-a-failed-scan, next-scan-works — is testable
 * without an Electron process, and this is the only code that has to know what
 * Electron calls those two signals.
 */
const createUtilityScanSupervisor = (addonPath: string, scanWorkerCommand: string): ScanSupervisor =>
    createScanSupervisor({
        timers: systemTimers,
        fork: () => {
            // `startNativeSurface` computes the leaf launch command once and
            // passes it here explicitly so the fork never re-reads colliding
            // override keys from `process.env`.
            const child = utilityProcess.fork(join(import.meta.dirname, 'scanWorker.js'), [], {
                env: buildScanWorkerEnv({
                    baseEnv: process.env,
                    addonPath,
                    scanWorkerCommand,
                    runtimeScopeEnv: runtimeScope?.environment,
                }),
                stdio: 'ignore',
            });
            return {
                postMessage: (message) => child.postMessage(message),
                onMessage: (listener) => {
                    child.on('message', listener);
                },
                onExit: (listener) => {
                    child.on('exit', listener);
                },
                kill: () => {
                    child.kill();
                },
            };
        },
    });

/**
 * The scale of the display a plugin editor window is on.
 *
 * The editor's own window when there is one, because an editor dragged to a
 * display of a different density has to be told; the DAW window otherwise,
 * which is where an editor is about to open, since an editor sized against the
 * primary display's scale is the wrong size on every other one.
 */
const editorWindowScaleFactor = (editor?: EditorWindow): number => {
    const daw = mainWindow !== undefined && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const bounds = editor?.getBounds() ?? daw?.getBounds();
    if (bounds === undefined) {
        return screen.getPrimaryDisplay().scaleFactor;
    }
    return screen.getDisplayMatching(bounds).scaleFactor;
};

/**
 * Build the native host and wire everything that depends on it.
 *
 * A missing or unloadable addon is reported and survived rather than fatal. The
 * renderer runs its browser path today, so a shell with no addon is the shell
 * that shipped in the previous packet — refusing to start would turn a build
 * step into an outage for a window that does not need the addon yet.
 */
const startNativeSurface = (): void => {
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
    try {
        const addon = loadNativeAddon({ path: addonPath, load: createRequire(import.meta.url) });
        nativeAddon = addon;
        nativeHost = createScopedNativeAddon({
            addon,
            scope: runtimeScope,
            onEvent: (event, payload) => forwardNativeEvent(event, payload, events, rendererTarget),
            requireExportState: true,
        });
    } catch (error) {
        if (runtimeScope !== undefined) {
            throw error;
        }
        console.error(formatNativeAddonLoadError({ addonPath, error, isPackaged: app.isPackaged }));
    }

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
        // Power-save policy (#2165), by command name only. The engine has had
        // no dedicated start command since #1984: `apply_graph_commands` is its
        // lazy bootstrap, and a batch it fulfilled means a running engine with a
        // live audio stream — playback, recording, and monitored idle all enter
        // through it. A fulfilled `retire_native_engine` is the shell-visible
        // moment that stream is gone. One that answered `rendering` (the engine
        // came back between a stall reading and the command) still releases:
        // the next fulfilled batch re-acquires, and erring toward sleep on that
        // rare recovery path is the safe direction.
        observeSettlement: (command, settlement) => {
            if (settlement !== 'fulfilled') {
                return;
            }
            if (command === APPLY_GRAPH_COMMANDS) {
                powerSave.audioActivityStarted();
            }
            if (command === RETIRE_NATIVE_ENGINE) {
                powerSave.audioActivityEnded();
            }
        },
        // Every exposed command except the one whose backend is another
        // process. Its channel is registered by `registerScanCommand`, so the
        // renderer-visible surface is identical either way.
        commands: EXPOSED_COMMANDS.filter((command) => command !== SCAN_PLUGINS),
    });

    registerVoiceDictation({ ipcMain, native: () => nativeHost, isTrustedFrameUrl: isAllowedFrameUrl });

    scanSupervisor = createUtilityScanSupervisor(addonPath, scanWorkerCommand);
    registerScanCommand({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        supervisor: scanSupervisor,
        acceptsCommand: pluginCommandAdmission.acceptsCommand,
    });

    if (nativeHost !== undefined) {
        pluginWindowHost = registerPluginWindowHost(nativeHost, {
            createWindow: createEditorWindow,
            getParentWindow: () => (mainWindow !== undefined && !mainWindow.isDestroyed() ? mainWindow : undefined),
            getScaleFactor: editorWindowScaleFactor,
            // A display added, removed, or rescaled changes the density under
            // every open editor at once, and none of them moved.
            watchDisplayChanges: (onChanged) => {
                screen.on('display-metrics-changed', onChanged);
            },
        });
    }
};

if (isPrimaryApplicationInstance) {
    const startup = app.whenReady().then(() => {
        if (app.isPackaged) {
            process.stdout.write(
                `${PACKAGED_RUNTIME_MARKER} node=${process.versions.node} electron=${process.versions.electron}\n`
            );
        }
        handleAppProtocol(resolveContentRoots());
        applyPermissionPolicy(session.defaultSession, { allowedOrigins: allowedOrigins() });

        // The frameless Linux chrome draws its own controls; the default
        // application menu would sit above them as a second, boilerplate title
        // bar. Only Linux is frameless: macOS keeps its menu because editing
        // shortcuts there come from the menu bar, and Windows keeps its native
        // chrome, menu included.
        if (process.platform === 'linux') {
            Menu.setApplicationMenu(null);
        } else if (process.platform === 'darwin') {
            rebuildMacApplicationMenu();
        }

        registerDialogChannels({
            ipcMain,
            isTrustedFrameUrl: isAllowedFrameUrl,
            dialogs: dialog,
            native: () => nativeHost,
        });
        registerPluginFolderChannels({
            ipcMain,
            isTrustedFrameUrl: isAllowedFrameUrl,
            dialogs: dialog,
            native: () => nativeHost,
        });
        registerPathChannels({
            ipcMain,
            isTrustedFrameUrl: isAllowedFrameUrl,
            // The same root-absolute path the web build uses, made absolute so it
            // also resolves from worker and worklet contexts.
            samplesBaseUrl: `${APP_ORIGIN}/samples`,
            join,
        });
        registerSystemChannels({
            ipcMain,
            isTrustedFrameUrl: isAllowedFrameUrl,
            totalMemoryBytes: totalmem,
            gpuMemoryBudget: () => readGpuMemoryBudget(nativeAddon),
        });
        registerWindowControlChannels({
            ipcMain,
            isTrustedFrameUrl: isAllowedFrameUrl,
            // The router keeps IPC events structurally untyped so it stays
            // Electron-free; an invoke event's sender is always a WebContents.
            // Anything else has no window to drive.
            windowForSender: (sender) => {
                if (typeof sender === 'object' && sender !== null && 'id' in sender) {
                    return BrowserWindow.fromWebContents(sender as WebContents);
                }
                return null;
            },
        });
        registerNativeMenuChannels({
            ipcMain,
            isTrustedFrameUrl: isAllowedFrameUrl,
            onProjectState: (state, sender) => {
                const senderWindow = windowOfSender(sender);
                if (senderWindow !== mainWindow) {
                    return;
                }
                nativeMenuProjectStateController.apply(state);
                nativeMenuActionDispatcher.rendererReady(senderWindow, state.rendererReady === true);
            },
            onSaveResult: (result) => windowCloseCoordinator.resolveSave(result),
            onSessionQuiesced: (result, sender) => {
                const senderWindow = windowOfSender(sender);
                if (senderWindow !== null) {
                    rendererSessionQuiescer.resolve(senderWindow, result);
                }
            },
            onSessionQuiesceStarted: (requestId, sender) => {
                const senderWindow = windowOfSender(sender);
                return senderWindow !== null && rendererSessionQuiescer.start(senderWindow, requestId);
            },
        });
        startNativeSurface();

        createAndActivateWindow();
        rendererStartupComplete = true;
    });
    void startup.catch((error: unknown) => {
        if (runtimeScope === undefined) {
            throw error;
        }
        console.error(`[shell] private runtime startup refused: ${String(error)}`);
        app.exit(1);
    });
}

/**
 * Quit is explicit (REQ-012).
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
    console.error(`[shell] render process gone: ${details.reason} (exitCode ${details.exitCode})`);
    if (details.reason === 'clean-exit') {
        return;
    }

    const crashedWindow = BrowserWindow.fromWebContents(contents);
    // Only the session window is recreated. A crashed webview belonging to
    // something else must not resurrect itself as the main window.
    if (crashedWindow !== mainWindow) {
        return;
    }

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
        console.error(`[shell] renderer crashed repeatedly, not recreating`);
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
    console.error(
        `[shell] child process gone: type=${details.type} reason=${details.reason} name=${details.name ?? 'unknown'}`
    );
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    activateMainWindow();
});
