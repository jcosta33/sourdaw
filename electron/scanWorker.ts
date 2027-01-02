/**
 * The plugin-scan `utilityProcess` entry point.
 *
 * This process is the scan supervisor, and only the supervisor: forked once
 * by the main process, it runs the scan through the native addon's
 * `scanPlugins` command and answers with the result. It never becomes a leaf
 * worker itself, and no CLAP or VST3 entry point is ever loaded here.
 *
 * ## Why the leaf never re-enters this process
 *
 * Native plugin scanning launches one bounded child process per candidate plugin
 * and needs a program to launch it as. That leaf used to be this same script,
 * re-entered by re-executing the Electron binary in its Node role — but a
 * packaged build fuses `RunAsNode` off, so that child silently started the full
 * Electron application instead of this script: it never wrote its response,
 * every candidate burned its leaf bound, and the scan budget expired before a
 * musician's plugin was ever reached.
 *
 * The leaf now runs in a native helper executable the application ships and
 * builds with no napi or Electron surface at all.
 * `scanWorkerLaunchEnvironment` names it to native scanning through
 * `SCAN_WORKER_COMMAND_ENV`, and native scanning launches it directly — no
 * runtime, Electron or otherwise, is ever re-entered to inspect a plugin. The
 * bounded child process, its timeout, its process-group kill and the path
 * authorization are all unchanged.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

import { createScopedNativeAddon } from './createScopedNativeAddon.js';
import { loadNativeAddon, resolveNativeAddonPath, type NativeCommand, type NativeHost } from './native.js';
import { resolveRuntimeScope } from './runtimeScope.js';

/**
 * The env var carrying the leaf spawn command to native scanning.
 *
 * Mirrors the native constant of the same name; the two names are
 * one contract, and tests pin them against each other so a rename on one side
 * cannot land alone.
 */
export const SCAN_WORKER_COMMAND_ENV = 'SOURDAW_PLUGIN_SCAN_WORKER_COMMAND' as const;

export type ScanWorkerCommand = {
    readonly program: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
};

/**
 * The command that launches the native scan helper as a leaf worker.
 *
 * No arguments and no environment beyond what native scanning itself appends:
 * the native scan helper is a plain executable, not a runtime that needs telling
 * how to behave. There is deliberately no `ELECTRON_RUN_AS_NODE` or any other
 * Electron-shaped entry here — the whole point of a dedicated helper is that no
 * runtime re-entry, fused on or off, is ever in the launch path again.
 */
export const scanWorkerCommand = (helperPath: string): ScanWorkerCommand => ({
    program: helperPath,
    args: [],
    env: {},
});

/**
 * The environment variable assignment that hands the leaf launch command to
 * native scanning.
 *
 * A plain object rather than a side effect on `process.env`:
 * {@link publishScanWorkerLaunch} applies this to the main process's own
 * environment, and the main process also reads it directly to seed
 * `buildScanWorkerEnv` when forking the scan-supervisor process (which never
 * calls this directly).
 */
export const scanWorkerLaunchEnvironment = (helperPath: string): { readonly [SCAN_WORKER_COMMAND_ENV]: string } => ({
    [SCAN_WORKER_COMMAND_ENV]: JSON.stringify(scanWorkerCommand(helperPath)),
});

/**
 * Publish the leaf launch command into a process environment, in place.
 *
 * Native scanning (`ScanWorkerCommand::resolve`) reads
 * `SCAN_WORKER_COMMAND_ENV` from whichever OS process environment the caller
 * making the native call actually runs under. The main process's own
 * `nativeHost` reaches native scanning directly through `load_plugin`'s targeted
 * rescan, not only through the forked supervisor's batch scan, so the key has to
 * be in this process's own environment too. The main process calls this
 * once, before `nativeHost` is built.
 */
export const publishScanWorkerLaunch = (env: NodeJS.ProcessEnv, helperPath: string): void => {
    Object.assign(env, scanWorkerLaunchEnvironment(helperPath));
};

export type ScanWorkerRequest = {
    readonly paths: readonly string[];
    readonly retryQuarantined?: boolean;
    readonly startOffset?: number;
};

/** Parse a supervisor request. An unrecognised message is answered, never obeyed. */
export const asScanWorkerRequest = (message: unknown): ScanWorkerRequest | undefined => {
    if (
        typeof message !== 'object' ||
        message === null ||
        !('paths' in message) ||
        !Array.isArray(message.paths) ||
        !message.paths.every((entry) => typeof entry === 'string')
    ) {
        return undefined;
    }
    let retryQuarantined: boolean | undefined;
    if ('retryQuarantined' in message) {
        // A present-but-wrong-typed field is refused along with the rest of
        // the message rather than silently dropped: a caller whose flag never
        // arrives would have every quarantined binary scanned again with no
        // sign that the retry request itself was lost.
        if (typeof message.retryQuarantined !== 'boolean') {
            return undefined;
        }
        retryQuarantined = message.retryQuarantined;
    }
    let startOffset: number | undefined;
    if ('startOffset' in message) {
        if (
            typeof message.startOffset !== 'number' ||
            !Number.isSafeInteger(message.startOffset) ||
            message.startOffset < 0 ||
            message.startOffset > 0xffff_ffff
        ) {
            return undefined;
        }
        startOffset = message.startOffset;
    }
    const parsed: { paths: string[]; retryQuarantined?: boolean; startOffset?: number } = { paths: message.paths };
    if (retryQuarantined !== undefined) {
        parsed.retryQuarantined = retryQuarantined;
    }
    if (startOffset !== undefined) {
        parsed.startOffset = startOffset;
    }
    return parsed;
};

/**
 * Read one addon method, failing by name rather than as `undefined is not a
 * function`.
 *
 * The returned function is bound to `host`: `implementation` is a napi class
 * method, and napi throws `Illegal invocation` when it is called with any
 * receiver other than the instance it was read off. A bare `host[method]`
 * reference loses that receiver the moment it is called on its own, so the
 * call goes through `Reflect.apply` with `host` fixed as `this` — the same
 * binding the router uses for the same class of addon call.
 */
export const nativeCommand = (host: NativeHost, method: string): NativeCommand => {
    const implementation = host[method];
    if (typeof implementation !== 'function') {
        throw new TypeError(`The native addon does not implement ${method}`);
    }
    return (...args) => Reflect.apply(implementation, host, args);
};

export type ScanWorkerResponse =
    { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string };

/**
 * Handle one supervisor request end to end: parse it, run the scan through
 * `scanPlugins`, and shape the response the supervisor's parser expects.
 *
 * Exported and pure of `parentPort` so a test can drive it directly with a
 * fake `scanPlugins` and assert exactly what it was called with — in
 * particular, that a parsed `retryQuarantined` actually reaches the native
 * call rather than being silently dropped between parsing and dispatch.
 */
export const handleScanRequest = async (message: unknown, scanPlugins: NativeCommand): Promise<ScanWorkerResponse> => {
    const request = asScanWorkerRequest(message);
    if (request === undefined) {
        return { ok: false, error: 'The plugin scan request was malformed' };
    }
    try {
        if (request.startOffset !== undefined) {
            return {
                ok: true,
                result: await scanPlugins(request.paths, request.retryQuarantined ?? false, request.startOffset),
            };
        }
        return { ok: true, result: await scanPlugins(request.paths, request.retryQuarantined ?? false) };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
};

export type StopHelpersOnTerminateInput = {
    readonly onTerminate: (listener: () => void) => void;
    readonly stopHelpers: () => unknown;
    readonly exit: () => void;
};

/**
 * Kill this process's per-plugin helpers before it exits on a terminate
 * request.
 *
 * The supervisor's `kill()` — on quit and at its own timeout — is SIGTERM on
 * POSIX, and the helpers live in process groups of their own, so nothing
 * else reaches them. `scanPlugins` is an async native task, which leaves this
 * thread free to run the handler mid-scan. The process exits even when the
 * stop throws: it was asked to end, and the helpers' own parent watch still
 * ends them once it has. On Windows `kill()` is `TerminateProcess` and no
 * handler runs; the kill-on-close job each helper is assigned to ends it
 * there.
 */
export const stopHelpersOnTerminate = ({ onTerminate, stopHelpers, exit }: StopHelpersOnTerminateInput): void => {
    onTerminate(() => {
        try {
            stopHelpers();
        } finally {
            exit();
        }
    });
};

const main = (): void => {
    const runtimeScope = resolveRuntimeScope(process.env);
    const addon = loadNativeAddon({
        path: resolveNativeAddonPath({
            env: process.env,
            // The utility process has no `app`, so it cannot ask whether the
            // build is packaged. It does not need to: main resolves the path
            // and passes it in the environment, and this fallback only covers a
            // developer running the script by hand.
            isPackaged: false,
            resourcesPath: process.resourcesPath,
            repoRoot: resolve(dirname(import.meta.dirname), '..'),
        }),
        load: createRequire(import.meta.url),
    });

    const host = createScopedNativeAddon({
        addon,
        scope: runtimeScope,
        requireExportState: false,
        onEvent: () => {
            // The scan path pushes no events, and this process has no renderer to
            // push them to. A sink that does nothing is deliberate: the addon
            // requires one, and forwarding from here would invent a second event
            // path that nothing listens on.
        },
    });
    const scanPlugins = nativeCommand(host, 'scanPlugins');
    stopHelpersOnTerminate({
        onTerminate: (listener) => {
            process.on('SIGTERM', listener);
        },
        stopHelpers: nativeCommand(host, 'stopPluginScanHelpers'),
        exit: () => process.exit(),
    });

    process.parentPort.on('message', (event) => {
        void handleScanRequest(event.data, scanPlugins).then((response) => {
            process.parentPort.postMessage(response);
        });
    });
};

// Only when this file is the process entry. A test importing it for the pure
// helpers above must not load a native addon or claim `parentPort`.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
    main();
}
