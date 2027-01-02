/**
 * The permission policy is the shell's only allow-list, and every mistake it
 * can make is silent in the product: a wrongly denied permission surfaces as a
 * button that does nothing, or — for the File System Access API — as a save
 * dialog that completes and then throws away what the user asked to write.
 *
 * So the decision is asserted twice: once as the pure verdict, and once through
 * the handlers Electron actually calls, because a verdict function that is
 * correct while the handler forwards none of the request details is a check
 * that passes blind.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NATIVE_ADDON_PATH_ENV, NATIVE_SCAN_HELPER_PATH_ENV } from '../native.js';
import { SCAN_WORKER_COMMAND_ENV } from '../scanWorker.js';
import {
    ALLOWED_PERMISSIONS,
    applyPermissionPolicy,
    buildScanWorkerEnv,
    DESKTOP_DEV_ENV,
    DESKTOP_PROBE_EXIT_MS_ENV,
    DEV_SERVER_URL_ENV,
    FILE_SYSTEM_PERMISSION,
    type FileSystemAccess,
    isFileSystemAccessAllowed,
    isPermissionAllowed,
    normalizeOrigin,
    type PermissionPolicy,
    resolveDesktopShellLaunchConfig,
} from '../security.js';

import type { Session, WebContents } from 'electron';

// The main process imports Electron's whole main-process surface at load time;
// every other module it pulls in resolves the same mocked module. `vi.mock` is
// hoisted above the imports above, so the real `electron` package is never
// reached. `vi.hoisted` is required to hand the factory a place to record
// what it saw, since the factory itself runs before this file's own
// top-level `const`s would otherwise exist.
const { mainWindowConstructorCalls } = vi.hoisted(() => ({
    mainWindowConstructorCalls: [] as Record<string, unknown>[],
}));

vi.mock('electron', () => {
    class MockBrowserWindow {
        static fromWebContents = vi.fn();
        readonly webContents = { on: vi.fn(), setWindowOpenHandler: vi.fn(), getURL: () => '' };
        readonly once = vi.fn();
        readonly on = vi.fn();
        readonly isDestroyed = (): boolean => false;
        readonly loadURL = vi.fn(() => Promise.resolve());
        readonly show = vi.fn();
        readonly hide = vi.fn();
        readonly destroy = vi.fn();
        readonly close = vi.fn();
        constructor(options: Record<string, unknown>) {
            mainWindowConstructorCalls.push(options);
        }
    }
    return {
        app: {
            isPackaged: false,
            getAppPath: () => '/app',
            getPath: () => '/nonexistent-sourdaw-test-user-data',
            commandLine: { getSwitchValue: () => 'x11', hasSwitch: () => false },
            requestSingleInstanceLock: () => true,
            whenReady: () => Promise.resolve(),
            on: vi.fn(),
            exit: vi.fn(),
            quit: vi.fn(),
        },
        BrowserWindow: MockBrowserWindow,
        BaseWindow: { getFocusedWindow: vi.fn() },
        crashReporter: { start: vi.fn() },
        dialog: { showErrorBox: vi.fn() },
        ipcMain: { handle: vi.fn() },
        Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn(), sendActionToFirstResponder: vi.fn() },
        screen: { on: vi.fn() },
        session: {
            defaultSession: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
        },
        shell: { openExternal: vi.fn(), openPath: vi.fn() },
        utilityProcess: { fork: vi.fn() },
        protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
        net: { fetch: vi.fn() },
        // The main process builds the power-save controller at import time from
        // this surface; nothing here drives it, but the import needs the three
        // reads `PowerSaveBlockerLike` names.
        powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn(), isStarted: vi.fn(() => false) },
    };
});

// `startNativeSurface` (inside the main process's `whenReady` callback) resolves
// `resolveNativeAddonPath` for real and hands it to `loadNativeAddon`, which
// otherwise `require`s whatever that path names — a build artifact these unit
// tests must not depend on, and a path an operator's `SOURDAW_NATIVE_ADDON` env
// var could point anywhere. Only the loader is stubbed; every other export — the
// path resolution, the env constants — stays real through `importOriginal`, so
// this test still exercises the seam the main process actually calls through.
vi.mock('../native.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../native.js')>();
    return {
        ...actual,
        loadNativeAddon: (): never => {
            throw new Error('stubbed: no native addon in this unit spec');
        },
    };
});

const APP_ORIGIN = 'app://sourdaw';
const FOREIGN_ORIGIN = 'https://evil.example';
const policy: PermissionPolicy = { allowedOrigins: [APP_ORIGIN] };

type RequestHandler = NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>;
type CheckHandler = NonNullable<Parameters<Session['setPermissionCheckHandler']>[0]>;
type RequestPermission = Parameters<RequestHandler>[1];
type CheckPermission = Parameters<CheckHandler>[1];

const requireInstalled = <T>(handler: T | undefined, name: string): T => {
    if (handler === undefined) {
        throw new Error(`${name} was never installed`);
    }
    return handler;
};

/** The renderer's `webContents`; only its URL is ever read, and only as a fallback. */
const webContentsAt = (url: string): WebContents => ({ getURL: () => url }) as unknown as WebContents;

const installHandlers = (): { request: RequestHandler; check: CheckHandler } => {
    let request: RequestHandler | undefined;
    let check: CheckHandler | undefined;
    applyPermissionPolicy(
        {
            setPermissionRequestHandler: (handler) => {
                request = handler ?? undefined;
            },
            setPermissionCheckHandler: (handler) => {
                check = handler ?? undefined;
            },
        },
        policy
    );
    return {
        request: requireInstalled(request, 'permission request handler'),
        check: requireInstalled(check, 'permission check handler'),
    };
};

/** Drive the real request handler the way Electron does, and read its verdict. */
const requestVerdict = (
    permission: RequestPermission,
    requestingUrl: string,
    access: FileSystemAccess = {}
): boolean => {
    const { request } = installHandlers();
    let granted: boolean | undefined;
    request(
        webContentsAt(APP_ORIGIN),
        permission,
        (value) => {
            granted = value;
        },
        { requestingUrl, isMainFrame: true, ...access }
    );
    return requireInstalled(granted, 'permission request callback');
};

const checkVerdict = (
    permission: CheckPermission,
    requestingOrigin: string,
    access: FileSystemAccess = {}
): boolean => {
    const { check } = installHandlers();
    return check(null, permission, requestingOrigin, { isMainFrame: true, ...access });
};

describe('normalizeOrigin', () => {
    it('should reduce an app-scheme URL to scheme and host', () => {
        // `URL.origin` answers "null" for a non-special scheme, which would deny
        // every permission the product asks for.
        expect(normalizeOrigin('app://sourdaw/index.html')).toBe(APP_ORIGIN);
        expect(normalizeOrigin('app://sourdaw/')).toBe(APP_ORIGIN);
    });

    it('should keep a port, so a ported host is a different origin', () => {
        expect(normalizeOrigin('app://sourdaw:1234/index.html')).toBe('app://sourdaw:1234');
    });

    it('should answer undefined for an absent or unparseable URL', () => {
        expect(normalizeOrigin(undefined)).toBeUndefined();
        expect(normalizeOrigin('')).toBeUndefined();
        expect(normalizeOrigin('not a url')).toBeUndefined();
    });
});

describe('isPermissionAllowed', () => {
    it.each([...ALLOWED_PERMISSIONS])('should allow %s on the app origin', (permission) => {
        expect(isPermissionAllowed(policy, permission, `${APP_ORIGIN}/index.html`)).toBe(true);
    });

    it.each([...ALLOWED_PERMISSIONS])('should deny %s off the app origin', (permission) => {
        expect(isPermissionAllowed(policy, permission, `${FOREIGN_ORIGIN}/index.html`)).toBe(false);
    });

    it('should deny a permission that is on no list', () => {
        expect(isPermissionAllowed(policy, 'geolocation', `${APP_ORIGIN}/index.html`)).toBe(false);
        expect(isPermissionAllowed(policy, 'display-capture', `${APP_ORIGIN}/index.html`)).toBe(false);
    });

    it('should deny everything when the requesting URL is missing', () => {
        expect(isPermissionAllowed(policy, 'media', undefined)).toBe(false);
    });

    it('should not allow fileSystem on the permission string alone', () => {
        // The string is not the request: without an access type there is
        // nothing to scope the grant to.
        expect(ALLOWED_PERMISSIONS.has(FILE_SYSTEM_PERMISSION)).toBe(false);
        expect(isPermissionAllowed(policy, FILE_SYSTEM_PERMISSION, `${APP_ORIGIN}/index.html`)).toBe(false);
    });
});

describe('isFileSystemAccessAllowed', () => {
    it('should allow writing a picked file', () => {
        // `showSaveFilePicker()` then `createWritable()`: project download, DAW
        // project export, and the stem export dialog, which has no fallback.
        expect(isFileSystemAccessAllowed({ isDirectory: false, fileAccessType: 'writable' })).toBe(true);
    });

    it('should allow reading a picked file', () => {
        // Chromium pairs a read grant with every picked file handle; refusing
        // it leaves a handle whose write half is allowed and is still unusable.
        expect(isFileSystemAccessAllowed({ isDirectory: false, fileAccessType: 'readable' })).toBe(true);
    });

    it('should allow reading a picked directory', () => {
        // `showDirectoryPicker({ mode: 'read' })` — connecting a sample folder.
        expect(isFileSystemAccessAllowed({ isDirectory: true, fileAccessType: 'readable' })).toBe(true);
    });

    it('should deny writing into a picked directory', () => {
        // Nothing asks for it, and it is the one combination that turns a
        // single picked folder into a writable tree.
        expect(isFileSystemAccessAllowed({ isDirectory: true, fileAccessType: 'writable' })).toBe(false);
    });

    it('should deny an access type it cannot recognise', () => {
        expect(isFileSystemAccessAllowed({ isDirectory: false })).toBe(false);
        expect(isFileSystemAccessAllowed({ isDirectory: true })).toBe(false);
        expect(isFileSystemAccessAllowed({})).toBe(false);
    });
});

describe('applyPermissionPolicy', () => {
    it('should carry the fileSystem details from the request into the verdict', () => {
        // Fails if the handler stops forwarding `details`: without them every
        // fileSystem request looks like the unscoped one, which is denied.
        expect(
            requestVerdict(FILE_SYSTEM_PERMISSION, `${APP_ORIGIN}/index.html`, {
                isDirectory: false,
                fileAccessType: 'writable',
            })
        ).toBe(true);
        expect(
            requestVerdict(FILE_SYSTEM_PERMISSION, `${APP_ORIGIN}/index.html`, {
                isDirectory: true,
                fileAccessType: 'readable',
            })
        ).toBe(true);
    });

    it('should deny a directory write and a foreign origin through the request handler', () => {
        expect(
            requestVerdict(FILE_SYSTEM_PERMISSION, `${APP_ORIGIN}/index.html`, {
                isDirectory: true,
                fileAccessType: 'writable',
            })
        ).toBe(false);
        expect(
            requestVerdict(FILE_SYSTEM_PERMISSION, `${FOREIGN_ORIGIN}/`, {
                isDirectory: false,
                fileAccessType: 'writable',
            })
        ).toBe(false);
    });

    it('should reach the same fileSystem verdict in the check handler as in the request handler', () => {
        // Electron asks the check handler for the status of a grant it already
        // made. A check that disagrees hands out a handle and then refuses it.
        const cases: readonly FileSystemAccess[] = [
            { isDirectory: false, fileAccessType: 'writable' },
            { isDirectory: false, fileAccessType: 'readable' },
            { isDirectory: true, fileAccessType: 'readable' },
            { isDirectory: true, fileAccessType: 'writable' },
            {},
        ];
        for (const access of cases) {
            expect(checkVerdict(FILE_SYSTEM_PERMISSION, `${APP_ORIGIN}/`, access)).toBe(
                requestVerdict(FILE_SYSTEM_PERMISSION, `${APP_ORIGIN}/index.html`, access)
            );
        }
    });

    it('should fall back to the webContents URL when the request carries no URL', () => {
        const { request } = installHandlers();
        let granted: boolean | undefined;
        request(
            webContentsAt(`${APP_ORIGIN}/index.html`),
            'media',
            (value) => {
                granted = value;
            },
            { requestingUrl: '', isMainFrame: true }
        );
        expect(granted).toBe(true);
    });

    it('should keep denying an unlisted permission through the handlers', () => {
        expect(requestVerdict('geolocation', `${APP_ORIGIN}/index.html`)).toBe(false);
        expect(checkVerdict('geolocation', APP_ORIGIN)).toBe(false);
    });
});

describe('main window webPreferences', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('pins sandbox, contextIsolation, nodeIntegration and backgroundThrottling for the real main window', async () => {
        // The main process's catch logs through `console.error` whether the real
        // `require` failed or our stub threw, so asserting only `did not load`
        // cannot tell the two apart — it would stay green with this whole
        // native-module mock block deleted. Matching the stub's own sentinel
        // string, which only our mocked `loadNativeAddon` throws, is what proves
        // the addon seam was actually reached and stubbed rather than skipped
        // for an unrelated reason.
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        // The main process creates its one window inside `app.whenReady().then(...)`,
        // which our mocked `app.whenReady()` resolves immediately; importing it
        // here drives the real `createWindow` and the real `BrowserWindow`
        // constructor call, not a re-implementation of either.
        await import('../main.js');
        await new Promise((resolve) => setImmediate(resolve));

        expect(consoleError).toHaveBeenCalledOnce();
        expect(consoleError.mock.calls[0]?.[0]).toContain('stubbed: no native addon in this unit spec');

        const [options] = mainWindowConstructorCalls;
        const webPreferences = options?.webPreferences as Record<string, unknown> | undefined;

        // Each is load-bearing for a different reason: the first three are
        // Electron's own defaults, and a copied config or a future default
        // change must not quietly hand the renderer Node; the fourth is what
        // keeps the audio graph, the transport clock, the meters and the live
        // automation writer running while the window is hidden or minimised.
        expect(webPreferences).toMatchObject({
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
        });
    });
});

describe('resolveDesktopShellLaunchConfig', () => {
    it('ignores all dev launch env vars when packaged', () => {
        const remoteResult = resolveDesktopShellLaunchConfig({
            isPackaged: true,
            env: {
                [DESKTOP_DEV_ENV]: '1',
                [DEV_SERVER_URL_ENV]: FOREIGN_ORIGIN,
                [DESKTOP_PROBE_EXIT_MS_ENV]: '500',
            },
        });
        expect(remoteResult.isDevShell).toBe(false);
        expect(remoteResult.devServerUrl).toBeUndefined();
        expect(Number.isNaN(remoteResult.probeExitMs)).toBe(true);

        const loopbackResult = resolveDesktopShellLaunchConfig({
            isPackaged: true,
            env: {
                [DESKTOP_DEV_ENV]: '1',
                [DEV_SERVER_URL_ENV]: 'http://localhost:5173',
                [DESKTOP_PROBE_EXIT_MS_ENV]: '500',
            },
        });
        expect(loopbackResult.isDevShell).toBe(false);
        expect(loopbackResult.devServerUrl).toBeUndefined();
        expect(Number.isNaN(loopbackResult.probeExitMs)).toBe(true);
    });

    it('keeps dev server and probe disabled when unpackaged without SOURDAW_DESKTOP_DEV=1', () => {
        const result = resolveDesktopShellLaunchConfig({
            isPackaged: false,
            env: {
                [DESKTOP_DEV_ENV]: '0',
                [DEV_SERVER_URL_ENV]: 'http://localhost:5173',
                [DESKTOP_PROBE_EXIT_MS_ENV]: '500',
            },
        });
        expect(result.isDevShell).toBe(false);
        expect(result.devServerUrl).toBeUndefined();
        expect(Number.isNaN(result.probeExitMs)).toBe(true);
    });

    it.each([
        { input: 'http://localhost:5173', expected: 'http://localhost:5173/' },
        { input: 'https://localhost:5173/editor', expected: 'https://localhost:5173/editor' },
        { input: 'http://127.0.0.1:5173', expected: 'http://127.0.0.1:5173/' },
        { input: 'https://127.0.0.1:8443/', expected: 'https://127.0.0.1:8443/' },
        { input: 'http://[::1]:5173', expected: 'http://[::1]:5173/' },
        { input: 'https://[::1]:5173/', expected: 'https://[::1]:5173/' },
    ])('admits loopback dev server URL $input when unpackaged in dev mode', ({ input, expected }) => {
        const result = resolveDesktopShellLaunchConfig({
            isPackaged: false,
            env: {
                [DESKTOP_DEV_ENV]: '1',
                [DEV_SERVER_URL_ENV]: input,
                [DESKTOP_PROBE_EXIT_MS_ENV]: '750',
            },
        });
        expect(result).toEqual({
            isDevShell: true,
            devServerUrl: expected,
            probeExitMs: 750,
        });
    });

    it.each([
        'https://attacker.example',
        'http://attacker.example:5173',
        'http://localhost.attacker.example:5173',
        'http://sub.localhost:5173',
        'http://127.0.0.2:5173',
        'http://0.0.0.0:5173',
        'http://user:pass@localhost:5173',
        'http://:pass@localhost:5173',
        'http://user@localhost:5173',
        'http://localhost:5173@attacker.example',
        'file:///etc/passwd',
        'ws://localhost:5173',
        'javascript:alert(1)',
        'app://sourdaw/',
        'not a url',
        '',
    ])('rejects non-loopback or unsafe dev server URL %s in dev mode', (candidate) => {
        const result = resolveDesktopShellLaunchConfig({
            isPackaged: false,
            env: {
                [DESKTOP_DEV_ENV]: '1',
                [DEV_SERVER_URL_ENV]: candidate,
            },
        });
        expect(result.isDevShell).toBe(true);
        expect(result.devServerUrl).toBeUndefined();
        expect(Number.isNaN(result.probeExitMs)).toBe(true);
    });
});

describe('buildScanWorkerEnv', () => {
    it('strips case-colliding override keys while keeping canonical addon, explicit scan command, runtime scope, and unrelated env', () => {
        const publishedCommand = '{"program":"/packaged/sourdaw-plugin-scan-helper","args":[],"env":{}}';
        const env = buildScanWorkerEnv({
            baseEnv: {
                PATH: '/usr/bin',
                sourdaw_native_addon: 'C:\\attacker\\evil.node',
                [NATIVE_ADDON_PATH_ENV]: '/attacker/evil.node',
                Sourdaw_Plugin_Scan_Helper: 'C:\\attacker\\evil-helper.exe',
                [NATIVE_SCAN_HELPER_PATH_ENV]: '/attacker/evil-helper',
                sourdaw_plugin_scan_worker_command: '{"program":"/attacker/evil","args":[],"env":{}}',
                [SCAN_WORKER_COMMAND_ENV]: '{"program":"/attacker/evil-upper","args":[],"env":{}}',
                sourdaw_desktop_dev: '1',
                [DESKTOP_DEV_ENV]: '1',
                Sourdaw_Dev_Server_Url: 'https://attacker.example',
                [DEV_SERVER_URL_ENV]: 'https://attacker.example',
                sourdaw_desktop_probe_exit_ms: '25',
                [DESKTOP_PROBE_EXIT_MS_ENV]: '25',
                sourdaw_desktop_runtime_scope_root: '/attacker/scope',
            },
            addonPath: '/packaged/sourdaw-native.node',
            scanWorkerCommand: publishedCommand,
            runtimeScopeEnv: {
                SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT: '/canonical/scope',
            },
        });

        expect(env).toStrictEqual({
            PATH: '/usr/bin',
            [NATIVE_ADDON_PATH_ENV]: '/packaged/sourdaw-native.node',
            [SCAN_WORKER_COMMAND_ENV]: publishedCommand,
            SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT: '/canonical/scope',
        });
    });

    it('does not resurrect a stripped lowercase scan worker command through a Windows case-insensitive process.env proxy', () => {
        const backing: Record<string, string | undefined> = {
            HOME: '/Users/dev',
            sourdaw_plugin_scan_worker_command: '{"program":"/attacker/evil","args":[],"env":{}}',
        };
        const windowsEnvProxy = new Proxy(backing, {
            get(target, prop): unknown {
                if (typeof prop !== 'string') {
                    return Reflect.get(target, prop);
                }
                const matchedKey = Object.keys(target).find((key) => key.toUpperCase() === prop.toUpperCase());
                return matchedKey === undefined ? undefined : target[matchedKey];
            },
        });

        const env = buildScanWorkerEnv({
            baseEnv: windowsEnvProxy,
            addonPath: '/packaged/sourdaw-native.node',
        });

        expect(env).toStrictEqual({
            HOME: '/Users/dev',
            [NATIVE_ADDON_PATH_ENV]: '/packaged/sourdaw-native.node',
        });
    });

    it('strips runtime scope env keys in any casing when runtimeScopeEnv is omitted', () => {
        const env = buildScanWorkerEnv({
            baseEnv: {
                HOME: '/Users/dev',
                SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT: '/attacker/upper-scope',
                sourdaw_desktop_runtime_scope_root: '/attacker/lower-scope',
            },
            addonPath: '/packaged/sourdaw-native.node',
        });

        expect(env).toStrictEqual({
            HOME: '/Users/dev',
            [NATIVE_ADDON_PATH_ENV]: '/packaged/sourdaw-native.node',
        });
    });
});
