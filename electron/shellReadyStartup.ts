import { writeFile } from 'node:fs/promises';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';

import {
    app,
    BrowserWindow,
    crashReporter,
    dialog,
    ipcMain,
    Menu,
    net,
    screen,
    session,
    shell,
    type WebContents,
} from 'electron';

import { createAppUpdateChecker, createUpdateCheckStateFile, type UpdateFetch } from './appUpdate.js';
import { CRASH_DUMPS_EXCLUDED_REASON, readLocalCrashDumps, startLocalCrashReporter } from './crashDumps.js';
import { readGpuMemoryBudget, type NativeAddon, type NativeHost } from './native.js';
import { PACKAGED_RUNTIME_MARKER } from './packagedRuntimeVersion.js';
import { handleAppProtocol, resolveContentRoots } from './protocol.js';
import { createSafeStartMarkerStore, type SafeStartMarkerStore } from './safeStartMarker.js';
import { applyPermissionPolicy } from './security.js';

import type {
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
import type { DiagnosticReportCrashContext, DiagnosticReportShellSnapshot } from './channels.js';
import type { DetachedPanelWindowManager } from './detachedPanelWindows.js';
import type { DiagnosticLogBuffer } from './diagnosticLog.js';
import type { createNativeMenuActionDispatcher } from './nativeMenuActionDispatcher.js';
import type { createNativeMenuProjectStateController } from './nativeMenuProjectState.js';
import type { createRendererSessionQuiescer } from './rendererSessionQuiescer.js';
import type { createWindowCloseCoordinator } from './windowCloseCoordinator.js';

export type StartShellReadyInput = {
    readonly getMainWindow: () => BrowserWindow | undefined;
    readonly getNativeHost: () => NativeHost | undefined;
    readonly getNativeAddon: () => NativeAddon | undefined;
    readonly allowedOrigins: () => readonly string[];
    readonly isAllowedFrameUrl: (url: string | undefined) => boolean;
    readonly rebuildMacApplicationMenu: () => void;
    readonly startNativeSurface: () => void;
    readonly createAndActivateWindow: (onShiftAtBoot?: () => void) => void;
    readonly nativeMenuProjectStateController: ReturnType<typeof createNativeMenuProjectStateController>;
    readonly nativeMenuActionDispatcher: ReturnType<typeof createNativeMenuActionDispatcher>;
    readonly windowCloseCoordinator: ReturnType<typeof createWindowCloseCoordinator>;
    readonly rendererSessionQuiescer: ReturnType<typeof createRendererSessionQuiescer>;
    readonly markRendererStartupComplete: () => void;
    readonly registerDialogChannels: typeof registerDialogChannels;
    readonly registerPluginFolderChannels: typeof registerPluginFolderChannels;
    readonly registerPathChannels: typeof registerPathChannels;
    readonly registerSystemChannels: typeof registerSystemChannels;
    readonly registerWindowControlChannels: typeof registerWindowControlChannels;
    readonly registerNativeMenuChannels: typeof registerNativeMenuChannels;
    readonly registerSafeStartChannels: typeof registerSafeStartChannels;
    readonly registerDiagnosticReportChannels?: typeof registerDiagnosticReportChannels;
    readonly registerAppUpdateChannels?: typeof registerAppUpdateChannels;
    readonly registerDetachedPanelChannels?: typeof registerDetachedPanelChannels;
    readonly detachedPanelWindows?: DetachedPanelWindowManager | (() => DetachedPanelWindowManager | undefined);
    readonly diagnosticLog?: DiagnosticLogBuffer;
    readonly onSafeStartCrashPromoterReady?: (promote: () => void) => void;
    readonly onShellReadyForExternalFiles?: () => void;
};

const safeAppVersion = (): string => {
    const getVersion: unknown = Reflect.get(app, 'getVersion');
    if (typeof getVersion !== 'function') {
        return 'unknown';
    }
    const version: unknown = Reflect.apply(getVersion, app, []);
    return typeof version === 'string' && version.length > 0 ? version : 'unknown';
};

const safeGetPath = (name: Parameters<typeof app.getPath>[0]): string | undefined => {
    const getPath: unknown = Reflect.get(app, 'getPath');
    if (typeof getPath !== 'function') {
        return undefined;
    }
    try {
        const pathValue: unknown = Reflect.apply(getPath, app, [name]);
        return typeof pathValue === 'string' && pathValue.length > 0 ? pathValue : undefined;
    } catch (error) {
        console.warn('[diagnostic-report] Failed to read app path:', error);
        return undefined;
    }
};

const readVersion = (key: string): string => {
    const value: unknown = Reflect.get(process.versions, key);
    return typeof value === 'string' && value.length > 0 ? value : 'unknown';
};

const buildCrashContext = (safeStartStore: SafeStartMarkerStore): DiagnosticReportCrashContext => {
    const marker = safeStartStore.getLastCrashMarker();
    if (marker === null) {
        return { crashedPreviously: false, loadingPlugins: [] };
    }
    const context: {
        crashedPreviously: true;
        startedAt?: string;
        projectOpen: boolean;
        loadingPlugins: DiagnosticReportCrashContext['loadingPlugins'];
    } = {
        crashedPreviously: true,
        projectOpen: marker.projectOpen,
        loadingPlugins: marker.loadingPlugins,
    };
    const startedAtDate = new Date(marker.startedAtMs);
    if (!Number.isNaN(startedAtDate.getTime())) {
        context.startedAt = startedAtDate.toISOString();
    }
    return context;
};

const collectDiagnosticSnapshot = (
    input: StartShellReadyInput,
    safeStartStore: SafeStartMarkerStore,
    crashReporterEnabled: boolean
): DiagnosticReportShellSnapshot => {
    const cpuList = cpus();
    const crashDumpsDir = safeGetPath('crashDumps');
    return {
        collectedAt: new Date().toISOString(),
        appVersion: safeAppVersion(),
        versions: {
            electron: readVersion('electron'),
            chrome: readVersion('chrome'),
            node: readVersion('node'),
            v8: readVersion('v8'),
        },
        system: {
            platform: process.platform,
            release: release(),
            arch: process.arch,
            cpuModel: cpuList[0]?.model ?? 'unknown',
            cpuCores: cpuList.length,
            totalMemoryBytes: totalmem(),
            gpuMemoryBudget: readGpuMemoryBudget(input.getNativeAddon()),
        },
        crashContext: buildCrashContext(safeStartStore),
        crashDumps: {
            enabled: crashReporterEnabled,
            excludedByDefaultReason: CRASH_DUMPS_EXCLUDED_REASON,
            dumps: crashDumpsDir !== undefined ? readLocalCrashDumps(crashDumpsDir) : [],
        },
        recentMainErrors: input.diagnosticLog?.snapshot() ?? [],
    };
};

const windowOfSender = (sender: unknown): BrowserWindow | null => {
    if (typeof sender === 'object' && sender !== null) {
        return BrowserWindow.fromWebContents(sender as WebContents);
    }
    return null;
};

const registerShellAppUpdateChannels = (input: StartShellReadyInput): void => {
    const { isAllowedFrameUrl, registerAppUpdateChannels } = input;
    if (registerAppUpdateChannels === undefined) {
        return;
    }
    const userDataDir = safeGetPath('userData');
    const stateFile = userDataDir !== undefined ? createUpdateCheckStateFile(userDataDir) : undefined;
    const fetchImpl: UpdateFetch =
        typeof Reflect.get(net, 'fetch') === 'function' ? (url, init) => net.fetch(url, init) : globalThis.fetch;
    const checker = createAppUpdateChecker({
        getCurrentVersion: safeAppVersion,
        fetchImpl,
        readLastCheckedAt: stateFile?.readLastCheckedAt,
        writeLastCheckedAt: stateFile?.writeLastCheckedAt,
    });
    registerAppUpdateChannels({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        checkForUpdate: (options) => checker.check(options),
        openExternal: (url) => shell.openExternal(url),
    });
};

const registerShellSupportChannels = (
    input: StartShellReadyInput,
    safeStartStore: SafeStartMarkerStore,
    crashReporterEnabled: boolean,
    detachedPanelWindows: DetachedPanelWindowManager | undefined
): void => {
    const { isAllowedFrameUrl, registerSafeStartChannels, registerDiagnosticReportChannels } = input;
    registerSafeStartChannels({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        store: safeStartStore,
    });
    registerDiagnosticReportChannels?.({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        collectSnapshot: () => collectDiagnosticSnapshot(input, safeStartStore, crashReporterEnabled),
        dialogs: dialog,
        writeTextFile: (filePath, content) => writeFile(filePath, content, 'utf8'),
    });
    if (detachedPanelWindows !== undefined) {
        input.registerDetachedPanelChannels?.({
            ipcMain,
            isTrustedFrameUrl: isAllowedFrameUrl,
            detachedPanelWindows,
        });
    }
    registerShellAppUpdateChannels(input);
};

const registerShellIpcChannels = (
    input: StartShellReadyInput,
    safeStartStore: SafeStartMarkerStore,
    crashReporterEnabled: boolean,
    detachedPanelWindows: DetachedPanelWindowManager | undefined
): void => {
    const {
        getMainWindow,
        getNativeHost,
        getNativeAddon,
        isAllowedFrameUrl,
        nativeMenuProjectStateController,
        nativeMenuActionDispatcher,
        windowCloseCoordinator,
        rendererSessionQuiescer,
        registerDialogChannels,
        registerPluginFolderChannels,
        registerPathChannels,
        registerSystemChannels,
        registerWindowControlChannels,
        registerNativeMenuChannels,
    } = input;

    registerDialogChannels({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        dialogs: dialog,
        native: () => getNativeHost(),
    });
    registerPluginFolderChannels({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        dialogs: dialog,
        native: () => getNativeHost(),
    });
    registerPathChannels({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        join,
    });
    registerSystemChannels({
        ipcMain,
        isTrustedFrameUrl: isAllowedFrameUrl,
        totalMemoryBytes: totalmem,
        gpuMemoryBudget: () => readGpuMemoryBudget(getNativeAddon()),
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
            if (senderWindow !== getMainWindow()) {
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
    registerShellSupportChannels(input, safeStartStore, crashReporterEnabled, detachedPanelWindows);
};

export const startShellReady = (input: StartShellReadyInput): Promise<void> => {
    const {
        allowedOrigins,
        rebuildMacApplicationMenu,
        startNativeSurface,
        createAndActivateWindow,
        markRendererStartupComplete,
    } = input;

    return app.whenReady().then(() => {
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

        const crashReporterEnabled = startLocalCrashReporter(crashReporter);

        const safeStartStore = createSafeStartMarkerStore({
            markerPath: join(app.getPath('userData'), 'safe-start-marker.json'),
            requestedByLaunch: app.commandLine.hasSwitch('safe-start'),
        });
        input.onSafeStartCrashPromoterReady?.(() => safeStartStore.promoteActiveMarkerOnRendererCrash());

        let detachedPanelWindows: DetachedPanelWindowManager | undefined;
        if (typeof input.detachedPanelWindows === 'function') {
            detachedPanelWindows = input.detachedPanelWindows();
        } else {
            detachedPanelWindows = input.detachedPanelWindows;
        }
        if (detachedPanelWindows !== undefined) {
            const reclampDetachedPanels = (): void => {
                detachedPanelWindows.reclampAllToVisibleDisplays();
            };
            screen.on('display-removed', reclampDetachedPanels);
            screen.on('display-metrics-changed', reclampDetachedPanels);
        }

        registerShellIpcChannels(input, safeStartStore, crashReporterEnabled, detachedPanelWindows);
        startNativeSurface();

        createAndActivateWindow(() => safeStartStore.noteLaunchSafeStartRequested());
        markRendererStartupComplete();
        input.onShellReadyForExternalFiles?.();
        return undefined;
    });
};
