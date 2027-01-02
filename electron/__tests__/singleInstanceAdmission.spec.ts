import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { MockBrowserWindow, state } = vi.hoisted(() => {
    type EventListener = (...args: unknown[]) => void;
    type Deferred = {
        readonly promise: Promise<void>;
        readonly resolve: () => void;
    };

    const deferred = (): Deferred => {
        let resolveReady = (): void => undefined;
        const promise = new Promise<void>((resolve) => {
            resolveReady = resolve;
        });
        return { promise, resolve: resolveReady };
    };

    class MockBrowserWindow {
        static fromWebContents = vi.fn(() => state.windows.at(-1) ?? null);
        private readonly eventListeners = new Map<string, EventListener[]>();
        private readonly onceListeners = new Map<string, Array<() => void>>();
        readonly webContents = {
            getURL: () => 'app://sourdaw/',
            on: vi.fn(),
            send: vi.fn(),
            setWindowOpenHandler: vi.fn(),
        };
        readonly once = vi.fn((event: string, listener: () => void) => {
            const listeners = this.onceListeners.get(event) ?? [];
            listeners.push(listener);
            this.onceListeners.set(event, listeners);
        });
        readonly on = vi.fn((event: string, listener: EventListener) => {
            const listeners = this.eventListeners.get(event) ?? [];
            listeners.push(listener);
            this.eventListeners.set(event, listeners);
        });
        readonly loadURL = vi.fn(() => Promise.resolve());
        readonly show = vi.fn();
        readonly hide = vi.fn();
        readonly close = vi.fn();
        readonly destroy = vi.fn(() => {
            this.destroyed = true;
            this.emitClosed();
        });
        readonly restore = vi.fn();
        readonly focus = vi.fn();
        destroyed = false;
        minimized = false;

        constructor(_options: Record<string, unknown>) {
            state.windows.push(this);
            state.order.push('window');
        }

        isDestroyed = (): boolean => this.destroyed;
        isMinimized = (): boolean => this.minimized;

        emitClosed(): void {
            const listeners = this.onceListeners.get('closed') ?? [];
            this.onceListeners.delete('closed');
            for (const listener of listeners) {
                listener();
            }
        }
    }

    const state = {
        lockGranted: true,
        isPackaged: false,
        ready: deferred(),
        listeners: new Map<string, EventListener>(),
        windows: [] as MockBrowserWindow[],
        order: [] as string[],
        exit: vi.fn(),
        requestLock: vi.fn(() => state.lockGranted),
        nativeLoads: vi.fn(),
        addonAvailable: false,
        ozonePlatform: '',
        probeX11Server: vi.fn(() => Promise.resolve(false)),
        execve: vi.fn((_file: string, _args: readonly string[], _env: NodeJS.ProcessEnv): void => {
            state.order.push('execve');
        }),
        registerPluginWindowHost:
            vi.fn<(native: object, deps: { editorEmbeddingRefusal: () => string | undefined }) => undefined>(),
        whenReady: vi.fn(() => state.ready.promise),
        reset: (): void => {
            state.lockGranted = true;
            state.isPackaged = false;
            state.ready = deferred();
            state.listeners.clear();
            state.windows.length = 0;
            state.order.length = 0;
            state.exit.mockClear();
            state.requestLock.mockClear();
            state.nativeLoads.mockClear();
            state.addonAvailable = false;
            state.ozonePlatform = '';
            state.probeX11Server.mockClear();
            state.execve.mockClear();
            state.registerPluginWindowHost.mockClear();
            state.whenReady.mockClear();
            MockBrowserWindow.fromWebContents.mockClear();
        },
    };

    return { MockBrowserWindow, state };
});

vi.mock('electron', () => ({
    app: {
        get isPackaged() {
            return state.isPackaged;
        },
        getAppPath: () => '/app',
        getPath: () => '/nonexistent-sourdaw-test-user-data',
        commandLine: {
            getSwitchValue: (name: string) => (name === 'ozone-platform' ? state.ozonePlatform : ''),
            hasSwitch: () => false,
        },
        requestSingleInstanceLock: () => {
            state.order.push('request-lock');
            return state.requestLock();
        },
        whenReady: () => state.whenReady(),
        on: (event: string, listener: (...args: unknown[]) => void) => {
            state.listeners.set(event, listener);
        },
        exit: state.exit,
        quit: vi.fn(),
    },
    BaseWindow: { getFocusedWindow: vi.fn() },
    BrowserWindow: MockBrowserWindow,
    crashReporter: { start: vi.fn() },
    dialog: { showErrorBox: vi.fn() },
    ipcMain: { handle: vi.fn() },
    Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn(), sendActionToFirstResponder: vi.fn() },
    net: { fetch: vi.fn() },
    protocol: {
        handle: vi.fn(),
        registerSchemesAsPrivileged: () => {
            state.order.push('register-scheme');
        },
    },
    screen: { on: vi.fn(), getPrimaryDisplay: vi.fn(), getDisplayMatching: vi.fn() },
    session: { defaultSession: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() } },
    shell: { openExternal: vi.fn(), openPath: vi.fn() },
    utilityProcess: { fork: vi.fn() },
    // The main process builds the power-save controller at import time from
    // this surface; nothing here drives it, but the import needs the three
    // reads `PowerSaveBlockerLike` names.
    powerSaveBlocker: { start: vi.fn(() => 0), stop: vi.fn(), isStarted: vi.fn(() => false) },
}));

vi.mock('../native.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../native.js')>();
    return {
        ...actual,
        loadNativeAddon: (): Record<string, never> => {
            state.nativeLoads();
            if (state.addonAvailable) {
                return {};
            }
            throw new Error('native addon intentionally absent in single-instance wiring test');
        },
        resolveNativeAddonPath: () => '/native-addon.node',
        resolveScanHelperPath: () => '/scan-helper',
    };
});

vi.mock('../createScopedNativeAddon.js', () => ({
    createScopedNativeAddon: () => ({ beginRendererSession: vi.fn() }),
}));

vi.mock('../x11ServerProbe.js', () => ({ probeX11Server: state.probeX11Server }));

vi.mock('../pluginGui.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../pluginGui.js')>()),
    registerPluginWindowHost: state.registerPluginWindowHost,
}));

const runtimeMarker = 'SOURDAW-PACKAGED-RUNTIME';

function watchRuntimeWrites(): string[] {
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, 'write').mockImplementation((...args) => {
        const chunk = args[0];
        if (typeof chunk === 'string' && chunk.startsWith(runtimeMarker)) {
            writes.push(chunk);
            state.order.push('runtime-observation');
            return true;
        }
        return original(...args);
    });
    return writes;
}

const flushStartup = async (): Promise<void> => {
    await vi.waitFor(() => expect(state.windows).toHaveLength(1));
};

const emitSecondInstance = (): void => {
    const listener = state.listeners.get('second-instance');
    if (listener === undefined) {
        throw new Error('main entry did not register second-instance');
    }
    listener();
};

const emitRendererCrash = (window: InstanceType<typeof MockBrowserWindow>): void => {
    MockBrowserWindow.fromWebContents.mockReturnValueOnce(window);
    const listener = state.listeners.get('render-process-gone');
    if (listener === undefined) {
        throw new Error('main entry did not register render-process-gone');
    }
    listener(undefined, {}, { reason: 'crashed', exitCode: 1 });
};

type ProcessErrorListener = (error: Error) => void;

const replaceProcessProperty = (name: 'platform' | 'execve', value: unknown): (() => void) => {
    const original = Object.getOwnPropertyDescriptor(process, name);
    Object.defineProperty(process, name, { value, configurable: true });
    return () => {
        if (original) {
            Object.defineProperty(process, name, original);
        } else {
            Reflect.deleteProperty(process, name);
        }
    };
};

let restoreExecve = (): void => undefined;
let stdoutErrorListeners: ProcessErrorListener[] = [];
let stderrErrorListeners: ProcessErrorListener[] = [];

describe('Electron main entry wiring', () => {
    beforeEach(() => {
        vi.resetModules();
        state.reset();
        stdoutErrorListeners = process.stdout.listeners('error');
        stderrErrorListeners = process.stderr.listeners('error');
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        // No case may replace the test runner's own process.
        restoreExecve = replaceProcessProperty('execve', state.execve);
    });

    afterEach(() => {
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
        restoreExecve();
        vi.restoreAllMocks();
    });

    it('exits a refused secondary before ready startup can create a renderer or native session', async () => {
        state.lockGranted = false;
        state.isPackaged = true;
        const writes = watchRuntimeWrites();

        await import('../main.js');

        expect(state.order).toEqual(['register-scheme', 'request-lock']);
        expect(state.exit).toHaveBeenCalledExactlyOnceWith(0);
        expect(state.whenReady).not.toHaveBeenCalled();
        expect(state.windows).toHaveLength(0);
        expect(state.nativeLoads).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    });

    it('admits the primary before startup without exiting and lets normal ready startup own a pre-ready launch', async () => {
        const writes = watchRuntimeWrites();
        await import('../main.js');

        expect(state.order).toEqual(['register-scheme', 'request-lock']);
        expect(state.whenReady).toHaveBeenCalledOnce();
        expect(state.exit).not.toHaveBeenCalled();

        emitSecondInstance();
        expect(state.windows).toHaveLength(0);

        state.ready.resolve();
        await flushStartup();
        expect(state.windows).toHaveLength(1);
        expect(state.nativeLoads).toHaveBeenCalledOnce();
        expect(state.exit).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    });

    it('writes exactly one version-only line from the packaged primary before renderer startup', async () => {
        state.isPackaged = true;
        const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
        const versions = Object.getOwnPropertyDescriptor(process, 'versions');
        Object.defineProperty(process, 'resourcesPath', { value: '/app/resources', configurable: true });
        Object.defineProperty(process, 'versions', {
            value: { ...process.versions, electron: '45.6.1' },
            configurable: true,
        });
        const writes = watchRuntimeWrites();
        try {
            await import('../main.js');
            expect(writes).toEqual([]);
            state.ready.resolve();
            await flushStartup();
            emitSecondInstance();
            expect(writes).toEqual([`${runtimeMarker} node=${process.versions.node} electron=45.6.1\n`]);
            expect(state.order).toEqual(['register-scheme', 'request-lock', 'runtime-observation', 'window']);
        } finally {
            if (resources) {
                Object.defineProperty(process, 'resourcesPath', resources);
            } else {
                Reflect.deleteProperty(process, 'resourcesPath');
            }
            if (versions) {
                Object.defineProperty(process, 'versions', versions);
            }
        }
    });

    it('shows and focuses a live primary whether or not it is minimized without allocating or restarting native startup', async () => {
        await import('../main.js');
        state.ready.resolve();
        await flushStartup();

        const primaryWindow = state.windows[0];
        if (primaryWindow === undefined) {
            throw new Error('ready startup did not create the primary window');
        }

        emitSecondInstance();

        expect(primaryWindow.restore).not.toHaveBeenCalled();
        expect(primaryWindow.show).toHaveBeenCalledOnce();
        expect(primaryWindow.focus).toHaveBeenCalledOnce();
        expect(state.windows).toHaveLength(1);
        expect(state.nativeLoads).toHaveBeenCalledOnce();
        expect(state.exit).not.toHaveBeenCalled();

        primaryWindow.minimized = true;
        emitSecondInstance();

        expect(primaryWindow.restore).toHaveBeenCalledOnce();
        expect(primaryWindow.show).toHaveBeenCalledTimes(2);
        expect(primaryWindow.focus).toHaveBeenCalledTimes(2);
        expect(state.windows).toHaveLength(1);
        expect(state.nativeLoads).toHaveBeenCalledOnce();
        expect(state.exit).not.toHaveBeenCalled();
    });

    it('adopts a replacement for a destroyed owner and does not allocate again when that replacement is activated', async () => {
        await import('../main.js');
        state.ready.resolve();
        await flushStartup();

        const primaryWindow = state.windows[0];
        if (primaryWindow === undefined) {
            throw new Error('ready startup did not create the primary window');
        }
        primaryWindow.destroy();

        emitSecondInstance();
        expect(state.windows).toHaveLength(2);
        expect(state.nativeLoads).toHaveBeenCalledOnce();

        const replacementWindow = state.windows[1];
        if (replacementWindow === undefined) {
            throw new Error('second-instance did not create a replacement');
        }
        emitSecondInstance();

        expect(state.windows).toHaveLength(2);
        expect(replacementWindow.show).toHaveBeenCalledOnce();
        expect(replacementWindow.focus).toHaveBeenCalledOnce();
        expect(state.nativeLoads).toHaveBeenCalledOnce();
        expect(state.exit).not.toHaveBeenCalled();
    });

    it('reopens one adopted window after the real crash teardown leaves no main-window owner', async () => {
        await import('../main.js');
        state.ready.resolve();
        await flushStartup();

        for (let crash = 0; crash < 4; crash += 1) {
            const currentWindow = state.windows.at(-1);
            if (currentWindow === undefined) {
                throw new Error('renderer crash did not have an owned window');
            }
            emitRendererCrash(currentWindow);
        }

        expect(state.windows).toHaveLength(4);
        expect(state.nativeLoads).toHaveBeenCalledOnce();

        emitSecondInstance();
        expect(state.windows).toHaveLength(5);

        const replacementWindow = state.windows[4];
        if (replacementWindow === undefined) {
            throw new Error('windowless primary did not reopen');
        }
        emitSecondInstance();

        expect(state.windows).toHaveLength(5);
        expect(replacementWindow.show).toHaveBeenCalledOnce();
        expect(replacementWindow.focus).toHaveBeenCalledOnce();
        expect(state.nativeLoads).toHaveBeenCalledOnce();
        expect(state.exit).not.toHaveBeenCalled();
    });

    const startOn = async (host: NodeJS.Platform, ozonePlatform: string) => {
        state.addonAvailable = true;
        state.ozonePlatform = ozonePlatform;
        const restorePlatform = replaceProcessProperty('platform', host);
        try {
            await import('../main.js');
            state.ready.resolve();
            await flushStartup();
            const deps = state.registerPluginWindowHost.mock.calls[0]?.[1];
            if (deps === undefined) {
                throw new Error('main entry did not register the plugin window host');
            }
            return deps.editorEmbeddingRefusal();
        } finally {
            restorePlatform();
        }
    };

    it.each([
        {
            host: 'linux',
            ozonePlatform: 'wayland',
            refusal: expect.stringContaining('could not connect to an X server'),
        },
        { host: 'linux', ozonePlatform: 'x11', refusal: undefined },
        { host: 'darwin', ozonePlatform: '', refusal: undefined },
        { host: 'win32', ozonePlatform: '', refusal: undefined },
    ] as const)(
        'tells the plugin window host whether editors embed on $host with the Ozone platform "$ozonePlatform"',
        async ({ host, ozonePlatform, refusal }) => {
            await expect(startOn(host, ozonePlatform)).resolves.toEqual(refusal);
            expect(state.probeX11Server).toHaveBeenCalledTimes(ozonePlatform === 'wayland' ? 1 : 0);
            expect(state.execve).not.toHaveBeenCalled();
        }
    );

    it('restarts on X11 before the profile lock and the native host', async () => {
        state.probeX11Server.mockResolvedValueOnce(true);
        // The real call never returns. This one does, so startup runs on and
        // shows what would have followed it.
        let nativeLoadsAtRestart: number | undefined;
        state.execve.mockImplementationOnce(() => {
            state.order.push('execve');
            nativeLoadsAtRestart = state.nativeLoads.mock.calls.length;
        });

        await startOn('linux', 'wayland');

        expect(state.order.slice(0, 3)).toEqual(['register-scheme', 'execve', 'request-lock']);
        expect(nativeLoadsAtRestart).toBe(0);
        expect(state.execve).toHaveBeenCalledExactlyOnceWith(
            process.execPath,
            [process.execPath, '--ozone-platform=x11', ...process.argv.slice(1)],
            process.env
        );
    });

    it('starts as usual on Wayland when Node rejects the restart before attempting it', async () => {
        state.probeX11Server.mockResolvedValueOnce(true);
        state.execve.mockImplementationOnce(() => {
            throw new Error('refused');
        });

        const refusal = await startOn('linux', 'wayland');

        expect(state.order).toEqual(['register-scheme', 'request-lock', 'window']);
        expect(refusal).toContain('start it again with --ozone-platform=x11');
    });
});
