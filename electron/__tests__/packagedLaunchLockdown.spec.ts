/**
 * Real main-process startup lockdown for packaged builds and dev-server URLs.
 *
 * Drives the main process directly with only the Electron runtime and the
 * native addon loader stubbed at the boundary, so reverting the packaged gate
 * in the main process or the native addon loader fails these assertions rather
 * than passing against a detached helper.
 */
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PATHS_SAMPLES_BASE_CHANNEL, SYSTEM_TOTAL_MEMORY_CHANNEL } from '../channels.js';
import { commandChannel, SCAN_PLUGINS } from '../commands.js';
import { NATIVE_ADDON_FILE, NATIVE_ADDON_PATH_ENV, NATIVE_SCAN_HELPER_FILE } from '../native.js';
import { APP_ENTRY_URL } from '../protocol.js';
import { SCAN_WORKER_COMMAND_ENV } from '../scanWorker.js';
import { DEV_SERVER_URL_ENV } from '../security.js';

import type { Session } from 'electron';

type CheckHandler = NonNullable<Parameters<Session['setPermissionCheckHandler']>[0]>;
type IpcHandler = (event: { readonly senderFrame: { readonly url: string } }, ...args: unknown[]) => unknown;
type ForkCallOptions = { readonly env?: Record<string, string | undefined> };

const { MockBrowserWindow, state } = vi.hoisted(() => {
    type WebContentsListener = (...args: unknown[]) => void;

    class MockBrowserWindow {
        static fromWebContents = vi.fn(() => state.windows.at(-1) ?? null);
        readonly webContentsListeners = new Map<string, WebContentsListener[]>();
        readonly webContents = {
            getURL: () => state.loadedUrl ?? '',
            on: vi.fn((event: string, listener: WebContentsListener) => {
                const listeners = this.webContentsListeners.get(event) ?? [];
                listeners.push(listener);
                this.webContentsListeners.set(event, listeners);
            }),
            send: vi.fn(),
            setWindowOpenHandler: vi.fn(),
            executeJavaScript: vi.fn(() => Promise.resolve('{}')),
        };
        readonly once = vi.fn();
        readonly on = vi.fn();
        readonly loadURL = vi.fn((url: string) => {
            state.loadedUrl = url;
            return Promise.resolve();
        });
        readonly show = vi.fn();
        readonly hide = vi.fn();
        readonly close = vi.fn();
        readonly destroy = vi.fn();
        readonly isDestroyed = (): boolean => false;
        readonly isMinimized = (): boolean => false;

        constructor(_options: Record<string, unknown>) {
            state.windows.push(this);
        }
    }

    const fork = vi.fn((_modulePath: string, _args: readonly string[], options?: ForkCallOptions) => {
        state.forkEnvs.push(options?.env ?? {});
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        return {
            on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
                const entries = listeners.get(event) ?? [];
                entries.push(listener);
                listeners.set(event, entries);
            }),
            postMessage: vi.fn(() => {
                queueMicrotask(() => {
                    for (const listener of listeners.get('message') ?? []) {
                        listener({ ok: true, result: [] });
                    }
                });
            }),
            kill: vi.fn(),
        };
    });

    const state = {
        isPackaged: true,
        windows: [] as MockBrowserWindow[],
        loadedUrl: undefined as string | undefined,
        loadedAddonPaths: [] as string[],
        forkEnvs: [] as Array<Record<string, string | undefined>>,
        fork,
        ipcHandlers: new Map<string, IpcHandler>(),
        permissionCheckHandler: undefined as CheckHandler | undefined,
        quit: vi.fn(),
        reset: (): void => {
            state.isPackaged = true;
            state.windows.length = 0;
            state.loadedUrl = undefined;
            state.loadedAddonPaths.length = 0;
            state.forkEnvs.length = 0;
            state.fork.mockClear();
            state.ipcHandlers.clear();
            state.permissionCheckHandler = undefined;
            state.quit.mockClear();
            MockBrowserWindow.fromWebContents.mockClear();
        },
    };

    return { MockBrowserWindow, state };
});

vi.mock('electron', () => ({
    app: {
        get isPackaged(): boolean {
            return state.isPackaged;
        },
        getAppPath: () => '/Applications/Sourdaw.app/Contents/Resources/app.asar',
        getPath: () => '/nonexistent-sourdaw-test-user-data',
        commandLine: { getSwitchValue: () => 'x11', hasSwitch: () => false },
        requestSingleInstanceLock: () => true,
        whenReady: () => Promise.resolve(),
        on: vi.fn(),
        exit: vi.fn(),
        quit: state.quit,
    },
    BaseWindow: { getFocusedWindow: vi.fn() },
    BrowserWindow: MockBrowserWindow,
    crashReporter: { start: vi.fn() },
    dialog: { showErrorBox: vi.fn() },
    ipcMain: {
        handle: vi.fn((channel: string, handler: IpcHandler) => {
            state.ipcHandlers.set(channel, handler);
        }),
    },
    Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn(), sendActionToFirstResponder: vi.fn() },
    net: { fetch: vi.fn() },
    protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
    screen: { on: vi.fn(), getPrimaryDisplay: vi.fn(), getDisplayMatching: vi.fn() },
    session: {
        defaultSession: {
            setPermissionRequestHandler: vi.fn(),
            setPermissionCheckHandler: vi.fn((handler: CheckHandler | null) => {
                state.permissionCheckHandler = handler ?? undefined;
            }),
        },
    },
    shell: { openExternal: vi.fn(), openPath: vi.fn() },
    utilityProcess: { fork: state.fork },
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn(), isStarted: vi.fn(() => false) },
}));

vi.mock('../native.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../native.js')>();
    return {
        ...actual,
        loadNativeAddon: ({ path }: { readonly path: string }): never => {
            state.loadedAddonPaths.push(path);
            throw new Error('stubbed: no compiled native addon in lockdown spec');
        },
    };
});

const PACKAGED_RESOURCES = '/Applications/Sourdaw.app/Contents/Resources';
const ATTACKER_ORIGIN = 'https://attacker.example';
const LOOPBACK_DEV_URL = 'http://localhost:5173/';
const UNTRUSTED_SENDER_RE = /rejected: the sender frame is not the application/u;

const bootMain = async (): Promise<InstanceType<typeof MockBrowserWindow>> => {
    await import('../main.js');
    await vi.waitFor(() => expect(state.windows).toHaveLength(1));
    const window = state.windows[0];
    if (window === undefined) {
        throw new Error('main entry did not create a window');
    }
    return window;
};

const checkPermission = (origin: string): boolean => {
    const handler = state.permissionCheckHandler;
    if (handler === undefined) {
        throw new Error('permission check handler was not installed');
    }
    return handler(null, 'media', origin, { isMainFrame: true });
};

const getSystemMemoryHandler = (): IpcHandler => {
    const handler = state.ipcHandlers.get(SYSTEM_TOTAL_MEMORY_CHANNEL);
    if (handler === undefined) {
        throw new Error(`IPC handler for ${SYSTEM_TOTAL_MEMORY_CHANNEL} was not registered`);
    }
    return handler;
};

const invokeSystemMemoryFrom = (url: string): unknown => getSystemMemoryHandler()({ senderFrame: { url } });

const samplesBaseFrom = (url: string): unknown => {
    const handler = state.ipcHandlers.get(PATHS_SAMPLES_BASE_CHANNEL);
    if (handler === undefined) {
        throw new Error('Samples base IPC handler was not registered');
    }
    return handler({ senderFrame: { url } });
};

const expectUntrustedSystemMemoryRejected = (url: string): void => {
    const handler = getSystemMemoryHandler();
    expect(() => handler({ senderFrame: { url } })).toThrow(UNTRUSTED_SENDER_RE);
};

const invokeScanPluginsFrom = async (url: string): Promise<unknown> => {
    const handler = state.ipcHandlers.get(commandChannel(SCAN_PLUGINS));
    if (handler === undefined) {
        throw new Error(`IPC handler for ${commandChannel(SCAN_PLUGINS)} was not registered`);
    }
    return await handler({ senderFrame: { url } }, [['/plugins']]);
};

const isNavigationBlocked = (window: InstanceType<typeof MockBrowserWindow>, targetUrl: string): boolean => {
    const listeners = window.webContentsListeners.get('will-navigate') ?? [];
    if (listeners.length === 0) {
        throw new Error('will-navigate listener was not installed');
    }
    let prevented = false;
    for (const listener of listeners) {
        listener(
            {
                preventDefault: () => {
                    prevented = true;
                },
            },
            targetUrl
        );
    }
    return prevented;
};

const parseScanHelperProgram = (raw: string | undefined): string => {
    if (raw === undefined) {
        throw new Error(`${SCAN_WORKER_COMMAND_ENV} was not published`);
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || !('program' in parsed) || typeof parsed.program !== 'string') {
        throw new Error(`unexpected ${SCAN_WORKER_COMMAND_ENV} payload: ${raw}`);
    }
    return parsed.program;
};

const readPublishedScanHelperProgram = (): string => parseScanHelperProgram(process.env[SCAN_WORKER_COMMAND_ENV]);

type ProcessErrorListener = (error: Error) => void;

let stdoutErrorListeners: ProcessErrorListener[] = [];
let stderrErrorListeners: ProcessErrorListener[] = [];
let resourcesPathDescriptor: PropertyDescriptor | undefined;

describe('packaged launch environment lockdown', () => {
    beforeEach(() => {
        vi.resetModules();
        state.reset();
        stdoutErrorListeners = process.stdout.listeners('error');
        stderrErrorListeners = process.stderr.listeners('error');
        resourcesPathDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
        Object.defineProperty(process, 'resourcesPath', {
            configurable: true,
            value: PACKAGED_RESOURCES,
        });
        vi.stubEnv('SOURDAW_DESKTOP_DEV', undefined);
        vi.stubEnv('SOURDAW_DEV_SERVER_URL', undefined);
        vi.stubEnv('SOURDAW_DESKTOP_PROBE_EXIT_MS', undefined);
        vi.stubEnv('SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT', undefined);
        vi.stubEnv('SOURDAW_NATIVE_ADDON', undefined);
        vi.stubEnv('SOURDAW_PLUGIN_SCAN_HELPER', undefined);
        vi.stubEnv(SCAN_WORKER_COMMAND_ENV, undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        if (resourcesPathDescriptor !== undefined) {
            Object.defineProperty(process, 'resourcesPath', resourcesPathDescriptor);
        } else {
            Reflect.deleteProperty(process, 'resourcesPath');
        }
        for (const listener of process.stdout.listeners('error')) {
            if (!stdoutErrorListeners.includes(listener)) {
                process.stdout.removeListener('error', listener);
            }
        }
        for (const listener of process.stderr.listeners('error')) {
            if (!stderrErrorListeners.includes(listener)) {
                process.stderr.removeListener('error', listener);
            }
        }
        vi.restoreAllMocks();
    });

    it('ignores all five dev and native binary env overrides in a packaged build', async () => {
        state.isPackaged = true;
        vi.stubEnv('SOURDAW_DESKTOP_DEV', '1');
        vi.stubEnv('SOURDAW_DEV_SERVER_URL', ATTACKER_ORIGIN);
        vi.stubEnv('SOURDAW_DESKTOP_PROBE_EXIT_MS', '25');
        vi.stubEnv('SOURDAW_NATIVE_ADDON', '/tmp/evil-addon.node');
        vi.stubEnv('SOURDAW_PLUGIN_SCAN_HELPER', '/tmp/evil-scan-helper');

        const window = await bootMain();
        expect(console.warn).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('Native commands are unavailable.')
        );
        expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining(NATIVE_ADDON_PATH_ENV));
        vi.useFakeTimers();

        expect(window.loadURL).toHaveBeenCalledExactlyOnceWith(APP_ENTRY_URL);
        expect(isNavigationBlocked(window, `${ATTACKER_ORIGIN}/`)).toBe(true);
        expect(isNavigationBlocked(window, APP_ENTRY_URL)).toBe(false);
        expect(checkPermission(APP_ENTRY_URL)).toBe(true);
        expect(checkPermission(`${ATTACKER_ORIGIN}/`)).toBe(false);
        expectUntrustedSystemMemoryRejected(`${ATTACKER_ORIGIN}/`);
        expect(invokeSystemMemoryFrom(APP_ENTRY_URL)).toBeDefined();
        expect(window.webContentsListeners.has('console-message')).toBe(false);
        expect(window.webContentsListeners.has('did-finish-load')).toBe(false);
        for (const listener of window.webContentsListeners.get('did-finish-load') ?? []) {
            listener();
        }
        await vi.advanceTimersByTimeAsync(50);
        expect(window.webContents.executeJavaScript).not.toHaveBeenCalled();
        expect(state.quit).not.toHaveBeenCalled();
        expect(state.loadedAddonPaths).toEqual([join(PACKAGED_RESOURCES, NATIVE_ADDON_FILE)]);
        expect(readPublishedScanHelperProgram()).toBe(
            join(PACKAGED_RESOURCES, NATIVE_SCAN_HELPER_FILE(process.platform))
        );
    });

    it('strips case-colliding override env keys when forking scanWorker in a packaged build', async () => {
        state.isPackaged = true;
        vi.stubEnv('sourdaw_native_addon', 'C:\\attacker\\evil.node');
        vi.stubEnv('SOURDAW_NATIVE_ADDON', '/tmp/evil-addon.node');
        vi.stubEnv('sourdaw_plugin_scan_helper', 'C:\\attacker\\evil-helper.exe');
        vi.stubEnv('SOURDAW_PLUGIN_SCAN_HELPER', '/tmp/evil-scan-helper');
        vi.stubEnv('sourdaw_plugin_scan_worker_command', '{"program":"/tmp/evil-worker","args":[],"env":{}}');
        vi.stubEnv(SCAN_WORKER_COMMAND_ENV, '{"program":"/tmp/evil-worker-upper","args":[],"env":{}}');
        vi.stubEnv('sourdaw_desktop_dev', '1');
        vi.stubEnv('sourdaw_dev_server_url', ATTACKER_ORIGIN);
        vi.stubEnv('sourdaw_desktop_probe_exit_ms', '25');

        await bootMain();
        vi.stubEnv('sourdaw_desktop_runtime_scope_root', '/tmp/evil-scope');
        await invokeScanPluginsFrom(APP_ENTRY_URL);

        expect(state.fork).toHaveBeenCalledOnce();
        const forkEnv = state.forkEnvs[0];
        if (forkEnv === undefined) {
            throw new Error('scan worker fork did not receive an env object');
        }
        const keysMatching = (target: string): string[] =>
            Object.keys(forkEnv).filter((key) => key.toUpperCase() === target);

        expect(keysMatching(NATIVE_ADDON_PATH_ENV)).toEqual([NATIVE_ADDON_PATH_ENV]);
        expect(forkEnv[NATIVE_ADDON_PATH_ENV]).toBe(join(PACKAGED_RESOURCES, NATIVE_ADDON_FILE));
        expect(keysMatching(SCAN_WORKER_COMMAND_ENV)).toEqual([SCAN_WORKER_COMMAND_ENV]);
        expect(parseScanHelperProgram(forkEnv[SCAN_WORKER_COMMAND_ENV])).toBe(
            join(PACKAGED_RESOURCES, NATIVE_SCAN_HELPER_FILE(process.platform))
        );
        expect(keysMatching('SOURDAW_PLUGIN_SCAN_HELPER')).toEqual([]);
        expect(keysMatching('SOURDAW_DESKTOP_DEV')).toEqual([]);
        expect(keysMatching('SOURDAW_DEV_SERVER_URL')).toEqual([]);
        expect(keysMatching('SOURDAW_DESKTOP_PROBE_EXIT_MS')).toEqual([]);
        expect(keysMatching('SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT')).toEqual([]);
    });

    it('serves samples from the trusted frame origin in the unpackaged dev shell', async () => {
        state.isPackaged = false;
        vi.stubEnv('SOURDAW_DESKTOP_DEV', '1');
        vi.stubEnv('SOURDAW_DEV_SERVER_URL', LOOPBACK_DEV_URL);

        await bootMain();

        expect(samplesBaseFrom(`${LOOPBACK_DEV_URL}projects/demo`)).toBe('http://localhost:5173/samples');
        expect(samplesBaseFrom(APP_ENTRY_URL)).toBe('app://sourdaw/samples');
        expect(() => samplesBaseFrom(ATTACKER_ORIGIN)).toThrow(UNTRUSTED_SENDER_RE);
    });

    it('keeps packaged samples on the app origin despite dev environment overrides', async () => {
        state.isPackaged = true;
        vi.stubEnv('SOURDAW_DESKTOP_DEV', '1');
        vi.stubEnv('SOURDAW_DEV_SERVER_URL', LOOPBACK_DEV_URL);

        await bootMain();

        expect(samplesBaseFrom(APP_ENTRY_URL)).toBe('app://sourdaw/samples');
        expect(() => samplesBaseFrom(LOOPBACK_DEV_URL)).toThrow(UNTRUSTED_SENDER_RE);
    });

    it('ignores even a loopback dev server URL in a packaged build', async () => {
        state.isPackaged = true;
        vi.stubEnv('SOURDAW_DESKTOP_DEV', '1');
        vi.stubEnv('SOURDAW_DEV_SERVER_URL', LOOPBACK_DEV_URL);

        const window = await bootMain();

        expect(console.warn).not.toHaveBeenCalled();
        expect(window.loadURL).toHaveBeenCalledExactlyOnceWith(APP_ENTRY_URL);
        expect(isNavigationBlocked(window, LOOPBACK_DEV_URL)).toBe(true);
        expect(checkPermission(LOOPBACK_DEV_URL)).toBe(false);
        expectUntrustedSystemMemoryRejected(LOOPBACK_DEV_URL);
        expect(invokeSystemMemoryFrom(APP_ENTRY_URL)).toBeDefined();
        expect(window.webContentsListeners.has('did-finish-load')).toBe(false);
    });

    it('rejects a non-loopback dev server URL even when running unpackaged in dev mode', async () => {
        state.isPackaged = false;
        vi.stubEnv('SOURDAW_DESKTOP_DEV', '1');
        vi.stubEnv('SOURDAW_DEV_SERVER_URL', ATTACKER_ORIGIN);

        const window = await bootMain();

        expect(console.warn).toHaveBeenCalledExactlyOnceWith(
            `[shell] ignored non-loopback or invalid ${DEV_SERVER_URL_ENV}; falling back to ${APP_ENTRY_URL}`
        );
        expect(window.loadURL).toHaveBeenCalledExactlyOnceWith(APP_ENTRY_URL);
        expect(isNavigationBlocked(window, `${ATTACKER_ORIGIN}/`)).toBe(true);
        expect(checkPermission(APP_ENTRY_URL)).toBe(true);
        expect(checkPermission(`${ATTACKER_ORIGIN}/`)).toBe(false);
        expectUntrustedSystemMemoryRejected(`${ATTACKER_ORIGIN}/`);
        expect(invokeSystemMemoryFrom(APP_ENTRY_URL)).toBeDefined();
        expect(window.webContentsListeners.has('console-message')).toBe(true);
        expect(window.webContentsListeners.has('did-finish-load')).toBe(true);
    });

    it('honors loopback dev server URL, dev probe exit timer, and native binary overrides when unpackaged', async () => {
        state.isPackaged = false;
        vi.stubEnv('SOURDAW_DESKTOP_DEV', '1');
        vi.stubEnv('SOURDAW_DEV_SERVER_URL', LOOPBACK_DEV_URL);
        vi.stubEnv('SOURDAW_DESKTOP_PROBE_EXIT_MS', '25');
        vi.stubEnv('SOURDAW_NATIVE_ADDON', '/custom/dev-addon.node');
        vi.stubEnv('SOURDAW_PLUGIN_SCAN_HELPER', '/custom/dev-helper');

        const window = await bootMain();
        expect(console.warn).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining(
                `Set ${NATIVE_ADDON_PATH_ENV} to a built addon; native commands are unavailable until then.`
            )
        );
        vi.useFakeTimers();

        expect(window.loadURL).toHaveBeenCalledExactlyOnceWith(LOOPBACK_DEV_URL);
        expect(isNavigationBlocked(window, LOOPBACK_DEV_URL)).toBe(false);
        expect(checkPermission(LOOPBACK_DEV_URL)).toBe(true);
        expect(invokeSystemMemoryFrom(LOOPBACK_DEV_URL)).toBeDefined();
        expect(window.webContentsListeners.has('console-message')).toBe(true);
        const didFinishLoadListeners = window.webContentsListeners.get('did-finish-load') ?? [];
        expect(didFinishLoadListeners).toHaveLength(1);
        for (const listener of didFinishLoadListeners) {
            listener();
        }
        await vi.advanceTimersByTimeAsync(50);
        expect(window.webContents.executeJavaScript).toHaveBeenCalledOnce();
        expect(state.quit).toHaveBeenCalledOnce();
        expect(state.loadedAddonPaths).toEqual(['/custom/dev-addon.node']);
        expect(readPublishedScanHelperProgram()).toBe('/custom/dev-helper');
    });
});
