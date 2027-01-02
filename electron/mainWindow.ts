import { join } from 'node:path';

import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';

import { WINDOW_HIDDEN_CHANGED_CHANNEL, WINDOW_MAXIMIZED_CHANGED_CHANNEL } from './channels.js';
import { bindMainWindowOwnerTeardown, notifyCurrentWindowDestroying } from './mainWindowTeardown.js';
import { APP_TITLE, resolveContentRoots, type ContentRoots } from './protocol.js';
import { isRendererReplacingNavigation, type createRendererSessionLifecycle } from './rendererSessionLifecycle.js';
import { completeMacCloseAfterSessionQuiesce, type createRendererSessionQuiescer } from './rendererSessionQuiescer.js';
import { requestApprovedWindowClose } from './shellComposition.js';
import { systemTimers } from './timers.js';
import { getWindowChromeOptions } from './windowChrome.js';
import { attachWebContentsPolicy } from './windowContentPolicy.js';
import { reportWindowFullScreen } from './windowFullScreen.js';
import { reportWindowVisibility } from './windowVisibility.js';

import type { DetachedPanelWindowManager } from './detachedPanelWindows.js';
import type { createHostedPluginDocument } from './hostedPluginDocument.js';
import type { NativeHost } from './native.js';
import type { createNativeMenuActionDispatcher } from './nativeMenuActionDispatcher.js';
import type { PluginWindowHost } from './pluginGui.js';
import type { createWindowCloseCoordinator } from './windowCloseCoordinator.js';

type MainWindowInput = {
    readonly windowCloseCoordinator: ReturnType<typeof createWindowCloseCoordinator>;
    readonly hostedPluginDocument: ReturnType<typeof createHostedPluginDocument>;
    readonly rendererSessionQuiescer: ReturnType<typeof createRendererSessionQuiescer>;
    readonly rendererSessionLifecycle: ReturnType<typeof createRendererSessionLifecycle>;
    readonly nativeMenuActionDispatcher: ReturnType<typeof createNativeMenuActionDispatcher>;
    readonly getMainWindow: () => BrowserWindow | undefined;
    readonly getNativeHost: () => NativeHost | undefined;
    readonly getPluginWindowHost: () => PluginWindowHost | undefined;
    readonly getCloseSessionQuiescedWindow: () => BrowserWindow | undefined;
    readonly setCloseSessionQuiescedWindow: (window: BrowserWindow | undefined) => void;
    readonly getDestroyMainWindowAfterEditorsDetach: () => ((force?: boolean) => Promise<boolean>) | undefined;
    readonly setDestroyMainWindowAfterEditorsDetach: (
        destroy: ((force?: boolean) => Promise<boolean>) | undefined
    ) => void;
    readonly isAllowedNavigation: (url: string) => boolean;
    readonly isDevShell: boolean;
    readonly probeExitMs: number;
    readonly onShiftAtBoot?: () => void;
    readonly detachedPanelWindows?: DetachedPanelWindowManager;
};

const windowOptionsFor = (contentRoots: ContentRoots): BrowserWindowConstructorOptions => {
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
            // live automation writer's only steady-state clock —
            // `armNativeLiveAutomationWriter` pumps once more to prime the first
            // write — so this option is also what keeps automation moving while
            // the window is hidden.
            backgroundThrottling: false,
            // The bundled preload, not a `tsc` emit. A sandboxed preload is
            // CommonJS and its `require` is a polyfill that resolves nothing
            // relative, so it has to arrive as one self-contained file.
            preload: join(import.meta.dirname, 'preload.cjs'),
        },
    };
    if (process.platform === 'linux') {
        windowOptions.icon = join(contentRoots.distDir, 'icon-transparent.png');
    }
    return windowOptions;
};

const attachWindowCloseHandler = (window: BrowserWindow, input: MainWindowInput): void => {
    const {
        windowCloseCoordinator,
        rendererSessionQuiescer,
        rendererSessionLifecycle,
        nativeMenuActionDispatcher,
        getCloseSessionQuiescedWindow,
        setCloseSessionQuiescedWindow,
        getDestroyMainWindowAfterEditorsDetach,
    } = input;

    window.on('close', (event) => {
        if (getCloseSessionQuiescedWindow() === window || windowCloseCoordinator.permitsClose()) {
            if (process.platform === 'darwin' && getCloseSessionQuiescedWindow() !== window) {
                event.preventDefault();
                void completeMacCloseAfterSessionQuiesce({
                    request: () => rendererSessionQuiescer.request(window),
                    shouldProceed: () => windowCloseCoordinator.permitsClose() && !window.isDestroyed(),
                    close: () => {
                        setCloseSessionQuiescedWindow(window);
                        window.close();
                    },
                    cancel: () => {
                        setCloseSessionQuiescedWindow(undefined);
                        rendererSessionLifecycle.cancelTeardown();
                    },
                });
                return;
            }
            rendererSessionLifecycle.approveTeardown();
            nativeMenuActionDispatcher.clearPending(window);
            if (getDestroyMainWindowAfterEditorsDetach() === undefined) {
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
};

const bindOwnerTeardown = (window: BrowserWindow, input: MainWindowInput): void => {
    const {
        windowCloseCoordinator,
        rendererSessionQuiescer,
        rendererSessionLifecycle,
        getMainWindow,
        getPluginWindowHost,
        getCloseSessionQuiescedWindow,
        setCloseSessionQuiescedWindow,
        setDestroyMainWindowAfterEditorsDetach,
    } = input;

    const destroyAfterEditorsDetach = bindMainWindowOwnerTeardown(
        window,
        getPluginWindowHost(),
        () => windowCloseCoordinator.permitsClose(),
        () => {
            setCloseSessionQuiescedWindow(undefined);
            rendererSessionQuiescer.cancel();
            rendererSessionLifecycle.cancelTeardown();
        },
        () => {
            notifyCurrentWindowDestroying({
                isCurrentWindow: () => getMainWindow() === window,
                notify: () => {
                    windowCloseCoordinator.markClosing();
                },
            });
        },
        () =>
            windowCloseCoordinator.permitsClose() &&
            (process.platform !== 'darwin' || getCloseSessionQuiescedWindow() === window),
        { timers: systemTimers }
    );
    setDestroyMainWindowAfterEditorsDetach(destroyAfterEditorsDetach);
};

export const createMainWindow = (input: MainWindowInput): BrowserWindow => {
    const {
        windowCloseCoordinator,
        hostedPluginDocument,
        rendererSessionQuiescer,
        getNativeHost,
        isAllowedNavigation,
        isDevShell,
        probeExitMs,
        onShiftAtBoot,
        detachedPanelWindows,
    } = input;

    windowCloseCoordinator.resetForWindow();
    const window = new BrowserWindow(windowOptionsFor(resolveContentRoots()));

    window.once('ready-to-show', () => window.show());
    window.once('closed', () => {
        hostedPluginDocument.endWindow(window);
        rendererSessionQuiescer.finalize(window);
        detachedPanelWindows?.closeAll();
    });
    // The frameless chrome's maximize button mirrors the native state; each
    // window reports its own transitions so a recreated window is wired fresh.
    window.on('maximize', () => window.webContents.send(WINDOW_MAXIMIZED_CHANGED_CHANNEL, true));
    window.on('unmaximize', () => window.webContents.send(WINDOW_MAXIMIZED_CHANGED_CHANNEL, false));
    reportWindowFullScreen(window);
    reportWindowVisibility(window, (hidden) => {
        window.webContents.send(WINDOW_HIDDEN_CHANGED_CHANNEL, hidden);
    });
    attachWindowCloseHandler(window, input);
    attachWebContentsPolicy(window, { isAllowedNavigation, isDevShell, probeExitMs, detachedPanelWindows });
    if (onShiftAtBoot !== undefined) {
        window.webContents.on('before-input-event', (_event, inputEvent) => {
            if (inputEvent.type === 'keyDown' && (inputEvent.key === 'Shift' || inputEvent.shift)) {
                onShiftAtBoot();
            }
        });
    }
    // A reload replaces this window's renderer without replacing the window,
    // so the session begun at creation does not cover it. The bump belongs at
    // the commit of the replacing navigation: module evaluation — dynamic
    // imports included — does not hold the load event, so the incoming
    // renderer's startup disarm can settle while the load is still in flight,
    // and an arm the outgoing page left must already be stale when that
    // happens. Commit is also the first evidence a vetoed navigation
    // cannot produce: `did-start-navigation` fires before the cancellable
    // navigation events and cannot itself be cancelled, so a navigation this
    // shell vetoes at `will-navigate` never reaches `did-navigate` — bumping
    // there stamped a replacement that never happened. The event is inherently
    // main-frame and cross-document: sub-frame completions report through
    // `did-frame-navigate`, same-document ones through `did-navigate-in-page`.
    window.webContents.on('did-navigate', (_event, url, httpResponseCode, httpStatusText) => {
        if (isRendererReplacingNavigation({ url, httpResponseCode, httpStatusText })) {
            hostedPluginDocument.commitDocument(window);
            getNativeHost()?.beginRendererSession();
        }
    });
    bindOwnerTeardown(window, input);
    return window;
};
