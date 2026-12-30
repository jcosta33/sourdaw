import { totalmem } from 'node:os';
import { join } from 'node:path';

import { app, BrowserWindow, dialog, ipcMain, Menu, session, type WebContents } from 'electron';

import { readGpuMemoryBudget, type NativeAddon, type NativeHost } from './native.js';
import { PACKAGED_RUNTIME_MARKER } from './packagedRuntimeVersion.js';
import { APP_ORIGIN, handleAppProtocol, resolveContentRoots } from './protocol.js';
import { applyPermissionPolicy } from './security.js';

import type {
    registerDialogChannels,
    registerNativeMenuChannels,
    registerPathChannels,
    registerPluginFolderChannels,
    registerSystemChannels,
    registerWindowControlChannels,
} from './appIpc.js';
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
    readonly createAndActivateWindow: () => void;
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
};

const windowOfSender = (sender: unknown): BrowserWindow | null => {
    if (typeof sender === 'object' && sender !== null) {
        return BrowserWindow.fromWebContents(sender as WebContents);
    }
    return null;
};

const registerShellIpcChannels = (input: StartShellReadyInput): void => {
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
        // The same root-absolute path the web build uses, made absolute so it
        // also resolves from worker and worklet contexts.
        samplesBaseUrl: `${APP_ORIGIN}/samples`,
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

        registerShellIpcChannels(input);
        startNativeSurface();

        createAndActivateWindow();
        markRendererStartupComplete();
        return undefined;
    });
};
