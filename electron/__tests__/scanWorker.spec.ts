/**
 * The scan worker's contract with native scanning.
 *
 * Everything here is a name or a shape that exists twice — once in TypeScript,
 * once in native scanning — and that fails silently when the two drift: native
 * scanning would fall back to re-executing the Electron binary, every plugin on
 * the machine would fail to scan, and the user would be shown an empty plugin
 * list rather than an error. So the Rust source is read at test time and the two
 * sides are pinned against each other.
 *
 * The worker's `main()` is guarded by an entry check, so importing it here does
 * not load a native addon or claim `parentPort`.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { resolveRuntimeScope } from '../runtimeScope.js';
import {
    asScanWorkerRequest,
    handleScanRequest,
    nativeCommand,
    publishScanWorkerLaunch,
    SCAN_WORKER_COMMAND_ENV,
    scanWorkerCommand,
    scanWorkerLaunchEnvironment,
    stopHelpersOnTerminate,
} from '../scanWorker.js';

import type { NativeHost } from '../native.js';

/**
 * Every production Rust source for the scan worker, in path order. A constant
 * or field lives in whichever responsibility module owns it, so reading one
 * file alone would let any of them drift.
 */
function readPolicySources(directory: string = 'crates/sourdaw-native/src/host/plugin_scan_worker'): string {
    return readdirSync(resolve(directory), { withFileTypes: true })
        .toSorted((left, right) => left.name.localeCompare(right.name))
        .flatMap((entry) => {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) {
                return entry.name === 'tests' ? [] : [readPolicySources(path)];
            }
            if (entry.name.endsWith('.rs') && entry.name !== 'tests.rs') {
                return [readFileSync(resolve(path), 'utf8')];
            }
            return [];
        })
        .join('\n');
}

const policySource = [
    readFileSync(resolve('crates/sourdaw-native/src/host/plugin_scan_worker.rs'), 'utf8'),
    readPolicySources(),
].join('\n');

const rustConstant = (name: string): string | undefined =>
    new RegExp(String.raw`pub const ${name}: &str = "([^"]+)"`, 'u').exec(policySource)?.[1];

describe('the launch contract with the Rust policy', () => {
    it('uses the env var name the policy reads', () => {
        // Renaming one side alone leaves native scanning unable to find its launch
        // command at all, so it falls back to re-executing the application
        // binary — the exact re-entry the helper exists to avoid.
        expect(rustConstant('SCAN_WORKER_COMMAND_ENV')).toBe(SCAN_WORKER_COMMAND_ENV);
    });

    it('declares the fields the policy deserializes', () => {
        // `program`, `args` and `env` are the `ScanWorkerCommand` struct's serde
        // field names; a mismatch is a parse error at scan time, per plugin.
        // The parse reads the exact string native scanning receives.
        const declared: unknown = JSON.parse(
            scanWorkerLaunchEnvironment('/resources/sourdaw-plugin-scan-helper')[SCAN_WORKER_COMMAND_ENV]
        );

        expect(declared).toEqual({
            program: '/resources/sourdaw-plugin-scan-helper',
            args: [],
            env: {},
        });
        for (const field of ['program', 'args', 'env']) {
            expect(policySource).toMatch(new RegExp(String.raw`pub ${field}:`, 'u'));
        }
    });

    it('launches the helper directly, with no arguments and no environment', () => {
        // The helper is a plain executable, not a runtime that needs telling
        // how to behave — unlike the Electron re-entry this replaces, there is
        // no `ELECTRON_RUN_AS_NODE` or any other launch-time flag to carry.
        const command = scanWorkerCommand('/Applications/Sourdaw.app/Contents/Resources/sourdaw-plugin-scan-helper');

        expect(command.program).toBe('/Applications/Sourdaw.app/Contents/Resources/sourdaw-plugin-scan-helper');
        expect(command.args).toEqual([]);
        expect(command.env).toEqual({});
        expect('ELECTRON_RUN_AS_NODE' in command.env).toBe(false);
    });

    it('leaves the worker arguments to the policy', () => {
        // Native scanning appends the marker, the format, and the two paths at
        // launch time; naming the marker here would be a second definition of
        // it, and the argument-parsing tests already live beside it in Rust.
        expect(scanWorkerCommand('/resources/sourdaw-plugin-scan-helper').args).not.toContain(
            rustConstant('WORKER_ARGUMENT')
        );
    });

    it('sets exactly the one env var the policy reads, carrying the launch command as JSON', () => {
        const launchEnvironment = scanWorkerLaunchEnvironment('/resources/sourdaw-plugin-scan-helper');

        expect(Object.keys(launchEnvironment)).toEqual([SCAN_WORKER_COMMAND_ENV]);
        const declared: unknown = JSON.parse(launchEnvironment[SCAN_WORKER_COMMAND_ENV]);
        expect(declared).toEqual({
            program: '/resources/sourdaw-plugin-scan-helper',
            args: [],
            env: {},
        });
    });
});

describe('publishing the launch command into a process environment', () => {
    // The main process's own `process.env` is where its singular `nativeHost`
    // reads the launch command from, for the targeted rescan path that never
    // goes through the forked supervisor's fork-time `env`. A main process that
    // dropped this call, or called it with the wrong path, would leave that path
    // falling back to re-executing the application binary — with every electron
    // test still green, because nothing else observes this handoff.
    it('writes the one key the policy reads, parsed as the launch command', () => {
        const env: NodeJS.ProcessEnv = {};

        publishScanWorkerLaunch(env, '/resources/sourdaw-plugin-scan-helper');

        expect(JSON.parse(env[SCAN_WORKER_COMMAND_ENV] ?? 'null')).toEqual({
            program: '/resources/sourdaw-plugin-scan-helper',
            args: [],
            env: {},
        });
    });

    it('overwrites a stale value already at that key', () => {
        const env: NodeJS.ProcessEnv = { [SCAN_WORKER_COMMAND_ENV]: 'stale' };

        publishScanWorkerLaunch(env, '/resources/sourdaw-plugin-scan-helper');

        expect(JSON.parse(env[SCAN_WORKER_COMMAND_ENV] ?? 'null')).toEqual({
            program: '/resources/sourdaw-plugin-scan-helper',
            args: [],
            env: {},
        });
    });
});

describe('the supervisor request', () => {
    it('accepts a list of roots with no retryQuarantined key', () => {
        // Omitted, not `retryQuarantined: undefined` — the key must be truly
        // absent so a caller cannot tell "omitted" from "explicitly false" by
        // inspecting the parsed shape.
        const request = asScanWorkerRequest({ paths: ['/Library/Audio/Plug-Ins/CLAP'] });
        expect(request).toStrictEqual({ paths: ['/Library/Audio/Plug-Ins/CLAP'] });
        expect(request && 'retryQuarantined' in request).toBe(false);
        expect(asScanWorkerRequest({ paths: [] })).toStrictEqual({ paths: [] });
    });

    it('accepts an explicit retryQuarantined: true', () => {
        expect(asScanWorkerRequest({ paths: ['/CLAP'], retryQuarantined: true })).toStrictEqual({
            paths: ['/CLAP'],
            retryQuarantined: true,
        });
    });

    it('accepts an explicit retryQuarantined: false', () => {
        expect(asScanWorkerRequest({ paths: ['/CLAP'], retryQuarantined: false })).toStrictEqual({
            paths: ['/CLAP'],
            retryQuarantined: false,
        });
    });

    it('refuses a present but non-boolean retryQuarantined rather than dropping it', () => {
        // A caller whose flag never arrives would have every quarantined
        // binary scanned again with no sign the retry request was lost — so a
        // wrong-typed field refuses the whole message instead of falling back
        // to "no retry".
        for (const retryQuarantined of ['true', 1, null, [], {}]) {
            expect(asScanWorkerRequest({ paths: ['/CLAP'], retryQuarantined })).toBeUndefined();
        }
    });

    it('accepts a valid non-negative integer startOffset and refuses invalid ones', () => {
        expect(asScanWorkerRequest({ paths: ['/CLAP'], startOffset: 0 })).toStrictEqual({
            paths: ['/CLAP'],
            startOffset: 0,
        });
        expect(asScanWorkerRequest({ paths: ['/CLAP'], startOffset: 128 })).toStrictEqual({
            paths: ['/CLAP'],
            startOffset: 128,
        });
        for (const startOffset of [-1, 1.5, '64', null, Number.NaN, 4_294_967_296]) {
            expect(asScanWorkerRequest({ paths: ['/CLAP'], startOffset })).toBeUndefined();
        }
    });

    it('refuses anything else rather than scanning a guess', () => {
        // The worker answers a malformed request; it never obeys one. A message
        // that is not a scan request reaching native scanning would hand it paths
        // that are not paths.
        for (const message of [undefined, null, 'scan', { paths: '/CLAP' }, { paths: ['/a', 7] }, { roots: [] }]) {
            expect(asScanWorkerRequest(message)).toBeUndefined();
        }
    });
});

describe('handling one supervisor request end to end', () => {
    it('passes an explicit retryQuarantined: true through to the native call', async () => {
        const scanPlugins = vi.fn().mockResolvedValue(['a']);

        const response = await handleScanRequest({ paths: ['/CLAP'], retryQuarantined: true }, scanPlugins);

        expect(scanPlugins).toHaveBeenCalledWith(['/CLAP'], true);
        expect(response).toEqual({ ok: true, result: ['a'] });
    });

    it('passes false to the native call when retryQuarantined is omitted', async () => {
        const scanPlugins = vi.fn().mockResolvedValue([]);

        await handleScanRequest({ paths: ['/CLAP'] }, scanPlugins);

        expect(scanPlugins).toHaveBeenCalledWith(['/CLAP'], false);
    });

    it('forwards startOffset to the native call when provided', async () => {
        const scanPlugins = vi.fn().mockResolvedValue(['chunk2']);

        const response = await handleScanRequest({ paths: ['/CLAP'], startOffset: 64 }, scanPlugins);

        expect(scanPlugins).toHaveBeenCalledWith(['/CLAP'], false, 64);
        expect(response).toEqual({ ok: true, result: ['chunk2'] });
    });

    it('answers a malformed message without calling the native addon at all', async () => {
        const scanPlugins = vi.fn();

        const response = await handleScanRequest({ paths: ['/CLAP'], retryQuarantined: 'yes' }, scanPlugins);

        expect(scanPlugins).not.toHaveBeenCalled();
        expect(response).toEqual({ ok: false, error: 'The plugin scan request was malformed' });
    });

    it('answers a rejected scan with its error message', async () => {
        const scanPlugins = vi.fn().mockRejectedValue(new Error('the scan roots are not readable'));

        const response = await handleScanRequest({ paths: ['/CLAP'] }, scanPlugins);

        expect(response).toEqual({ ok: false, error: 'the scan roots are not readable' });
    });
});

// Neither dictation nor granting a file path is reachable through
// `nativeCommand`; these satisfy the host shape and throw so a test that
// somehow routes into one fails loudly.
const unroutableStubs = {
    beginRendererSession: () => {
        throw new Error('Unexpected session call: beginRendererSession');
    },
    startDictation: () => {
        throw new Error('Unexpected dictation call: startDictation');
    },
    stopDictation: () => {
        throw new Error('Unexpected dictation call: stopDictation');
    },
    cancelDictation: () => {
        throw new Error('Unexpected dictation call: cancelDictation');
    },
    grantPath: () => {
        throw new Error('Unexpected grant call: grantPath');
    },
    grantPluginFolder: () => {
        throw new Error('Unexpected grant call: grantPluginFolder');
    },
} satisfies Pick<
    NativeHost,
    'beginRendererSession' | 'startDictation' | 'stopDictation' | 'cancelDictation' | 'grantPath' | 'grantPluginFolder'
>;

describe('reading a method off the addon', () => {
    it('calls the implementation with the host as its receiver, forwarding the arguments', () => {
        // A plain function, like a napi class method, throws when called with
        // any receiver other than the host it was read off. An implementation
        // that ignored `this` could not distinguish a bound call from a bare
        // reference, so this is what actually observes the binding.
        const host: NativeHost = {
            shutdown: () => undefined,
            ...unroutableStubs,
            scanPlugins(this: unknown, ...args: readonly unknown[]) {
                if (this !== host) {
                    throw new TypeError('Illegal invocation');
                }
                return args;
            },
        };

        expect(nativeCommand(host, 'scanPlugins')(['/CLAP'], true)).toEqual([['/CLAP'], true]);
    });

    it('fails by name when an addon build does not publish it', () => {
        // `undefined is not a function`, thrown from inside a message handler,
        // gives no way to tell which method a stale addon is missing.
        expect(() => nativeCommand({ shutdown: () => undefined, ...unroutableStubs }, 'scanPlugins')).toThrow(
            /does not implement scanPlugins/u
        );
    });
});

describe('stopping helpers when the utility is told to terminate', () => {
    const installed = (stopHelpers: () => unknown, calls: string[]): (() => void) => {
        let listener: (() => void) | undefined;
        stopHelpersOnTerminate({
            onTerminate: (registered) => {
                listener = registered;
            },
            stopHelpers,
            exit: () => calls.push('exit'),
        });
        if (listener === undefined) {
            throw new TypeError('no terminate listener was installed');
        }
        return listener;
    };

    it('stops the helpers before it exits', () => {
        const calls: string[] = [];
        const listener = installed(() => calls.push('stop'), calls);

        expect(calls).toEqual([]);
        listener();

        expect(calls).toEqual(['stop', 'exit']);
    });

    it('still exits when stopping the helpers throws', () => {
        const calls: string[] = [];
        const listener = installed(() => {
            throw new Error('addon refused');
        }, calls);

        expect(listener).toThrow('addon refused');
        expect(calls).toEqual(['exit']);
    });
});

describe('actual scoped scan utility entry', () => {
    it('selects the inherited root through the checked factory and keeps receiver-bound scan dispatch', async () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-scan-scope-')));
        const root = join(home, '.sourdaw-native-runtime-scopes-v1', randomUUID());
        mkdirSync(root, { recursive: true });
        const scope = resolveRuntimeScope({ SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT: root });
        if (scope === undefined) {
            throw new Error('fixture scope missing');
        }
        for (const path of Object.values(scope.paths)) {
            mkdirSync(path, { recursive: true });
        }
        const oldConstructor = vi.fn();
        const scan = vi.fn();
        class Host {
            static withRuntimeScopeV1 = vi.fn(() => Object.create(Host.prototype));
            constructor() {
                oldConstructor();
            }
            shutdown() {
                return undefined;
            }
            grantPath() {
                return undefined;
            }
            beginRendererSession() {
                return 0;
            }
            startDictation() {
                return undefined;
            }
            stopDictation() {
                return undefined;
            }
            cancelDictation() {
                return undefined;
            }
            runtimeScopeInfoV1() {
                return { ...scope?.paths, version: 1, exportStateAvailable: false };
            }
            scanPlugins(this: Host, ...args: unknown[]) {
                expect(this).toBeInstanceOf(Host);
                scan(...args);
                return ['scanned'];
            }
            stopPluginScanHelpers(this: Host) {
                stopReceivers.push(this);
                terminateOrder.push('stop');
            }
        }
        const stopReceivers: unknown[] = [];
        const terminateOrder: string[] = [];
        class ExitRequested extends Error {}
        const terminateListenersBefore = new Set(process.listeners('SIGTERM'));
        const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
            terminateOrder.push('exit');
            throw new ExitRequested();
        });
        const on = vi.fn();
        const postMessage = vi.fn();
        const originalArgv = process.argv;
        const originalPort = Object.getOwnPropertyDescriptor(process, 'parentPort');
        vi.resetModules();
        vi.doMock('../native.js', async (importOriginal) => ({
            ...(await importOriginal<typeof import('../native.js')>()),
            loadNativeAddon: () => ({ SourdawNative: Host }),
        }));
        vi.stubEnv('SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT', root);
        process.argv = [originalArgv[0] ?? '', resolve('electron/scanWorker.ts')];
        Object.defineProperty(process, 'parentPort', { configurable: true, value: { on, postMessage } });
        try {
            await import('../scanWorker.js');
            expect(Host.withRuntimeScopeV1).toHaveBeenCalledExactlyOnceWith(expect.any(Function), root);
            expect(oldConstructor).not.toHaveBeenCalled();
            const listener: unknown = on.mock.calls[0]?.[1];
            if (typeof listener !== 'function') {
                throw new TypeError('utility did not register parentPort');
            }
            listener({ data: { paths: ['/fixture/plugin.clap'], retryQuarantined: true } });
            await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ ok: true, result: ['scanned'] }));
            expect(scan).toHaveBeenCalledExactlyOnceWith(['/fixture/plugin.clap'], true);
            const terminateListeners = process
                .listeners('SIGTERM')
                .filter((entry) => !terminateListenersBefore.has(entry));
            expect(terminateListeners).toHaveLength(1);
            expect(terminateOrder).toEqual([]);

            const terminate = terminateListeners[0];
            if (terminate === undefined) {
                throw new TypeError('utility did not install a SIGTERM listener');
            }
            expect(() => terminate('SIGTERM')).toThrow(ExitRequested);

            expect(terminateOrder).toEqual(['stop', 'exit']);
            expect(stopReceivers).toHaveLength(1);
            expect(stopReceivers[0]).toBeInstanceOf(Host);
        } finally {
            exit.mockRestore();
            for (const entry of process.listeners('SIGTERM')) {
                if (!terminateListenersBefore.has(entry)) {
                    process.removeListener('SIGTERM', entry);
                }
            }
            process.argv = originalArgv;
            if (originalPort === undefined) {
                Reflect.deleteProperty(process, 'parentPort');
            } else {
                Object.defineProperty(process, 'parentPort', originalPort);
            }
            vi.unstubAllEnvs();
            vi.doUnmock('../native.js');
            rmSync(home, { recursive: true, force: true });
        }
    });
});
