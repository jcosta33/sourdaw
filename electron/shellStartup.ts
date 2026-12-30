import { app } from 'electron';

import { processDisplayServerHost, startOnX11WhenPossible, type WaylandStay } from './linuxDisplayServer.js';
import { APP_ENTRY_URL, APP_ORIGIN, registerAppScheme } from './protocol.js';
import { resolveRuntimeScope } from './runtimeScope.js';
import {
    DEV_SERVER_URL_ENV,
    isNavigationAllowed,
    resolveDesktopShellLaunchConfig,
    trustedFrameGuard,
} from './security.js';

export type ShellStartup = {
    readonly runtimeScope: ReturnType<typeof resolveRuntimeScope>;
    readonly waylandStay: WaylandStay | undefined;
    readonly isPrimaryApplicationInstance: boolean;
    readonly entryUrl: string;
    readonly isDevShell: boolean;
    readonly probeExitMs: number;
    readonly allowedOrigins: () => readonly string[];
    readonly isAllowedNavigation: (url: string) => boolean;
    readonly isAllowedFrameUrl: (url: string | undefined) => boolean;
};

/** The pre-ready bootstrap, in the one order Chromium's process model requires. */
export const startShellStartup = async (): Promise<ShellStartup> => {
    // Logging must never crash the shell. When stdout or stderr is a closed pipe
    // — a packaged app whose parent went away — every console write raises EPIPE,
    // and an unhandled stream error becomes an uncaughtException dialog per write.
    process.stdout.on('error', () => undefined);
    process.stderr.on('error', () => undefined);

    // Before any await. Chromium builds its privileged-scheme table once, at
    // `ready`, and a scheme registered later is silently an ordinary opaque scheme.
    // On macOS with Electron 45 a top-level await here finished before `ready`; on
    // Linux the package smoke is what proves it.
    registerAppScheme();

    // Ahead of the profile lock, so a process about to be replaced never takes it.
    const displayServer = startOnX11WhenPossible(
        processDisplayServerHost(() => app.commandLine.getSwitchValue('ozone-platform'))
    );
    const waylandStay = displayServer.kind === 'pending' ? await displayServer.restart() : displayServer.stay;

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
    // the Chromium implementation carries an open renderer-memory-safety bug.
    // Re-add it when the engine actually requests a quantum, or drop the idea
    // entirely once Electron ships a Chromium where it is default-on.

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

    return {
        runtimeScope,
        waylandStay,
        isPrimaryApplicationInstance,
        entryUrl,
        isDevShell,
        probeExitMs,
        allowedOrigins,
        isAllowedNavigation,
        isAllowedFrameUrl,
    };
};
