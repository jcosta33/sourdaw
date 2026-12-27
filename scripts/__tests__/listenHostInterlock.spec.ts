import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { assertSignalAllowed } from '../listening/runner/appProcessTree.ts';
import { readDefaultDevice, readDefaultDeviceAsync, setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { descendsFrom, underTest } from '../listening/runner/hostInterlock.ts';
import { launchApp } from '../listening/runner/launchApp.ts';
import { acquireLock, LIVE_CAPTURE_LOCK } from '../listening/runner/lockFile.ts';
import { snapshotLocations } from '../listening/runner/registryVerification.ts';

// No child process can start here, so a broken refusal cannot reach SwitchAudioSource.
vi.mock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    execFile: vi.fn(),
    execFileSync: vi.fn(),
    spawn: vi.fn(),
    spawnSync: vi.fn(),
}));

/**
 * Every function of `node:fs` and `node:fs/promises` is doubled: a call that names the host's lock
 * folder in a direct path argument (string, Buffer or URL), reads included, ends here. A path carried
 * in options, such as `globSync`'s `cwd`, is not seen. Other paths go to the real filesystem.
 */
const hostFolder = await vi.hoisted(async () => {
    const { resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const path = '/Volumes/Development/.agents/artifacts/sourdaw/listening';
    const calls: string[] = [];
    const doubles = new WeakSet();
    const state = {
        path,
        calls,
        doubles,
        answer: (_name: string, _paths: readonly string[]): unknown => undefined,
        double,
    };

    function hostPaths(values: readonly unknown[]): string[] {
        const named = values.flatMap((value) => {
            if (value instanceof URL) {
                return value.protocol === 'file:' ? [fileURLToPath(value)] : [];
            }
            return typeof value === 'string' || Buffer.isBuffer(value) ? [resolve(value.toString())] : [];
        });
        return named.some((name) => name === path || name.startsWith(`${path}/`)) ? named : [];
    }

    /** The double of a function, class or namespace object; other values are returned as they are. */
    function double(name: string, value: unknown): unknown {
        if (typeof value === 'object' && value !== null) {
            return Object.fromEntries(
                Object.entries(value).map(([key, entry]) => [key, double(`${name}.${key}`, entry)])
            );
        }
        if (typeof value !== 'function') {
            return value;
        }
        const proxy = new Proxy(value, {
            apply(target, self, args) {
                const paths = hostPaths(args);
                if (paths.length > 0) {
                    calls.push(name);
                    return state.answer(name, paths);
                }
                return Reflect.apply(target, self, args);
            },
            construct(target, args, newTarget) {
                if (hostPaths(args).length > 0) {
                    calls.push(name);
                    throw new Error(`${name} on the host's lock folder is doubled.`);
                }
                return Reflect.construct(target, args, newTarget);
            },
            // `realpathSync.native` and the promisify forms are functions of their own.
            get(target, key, receiver) {
                const property: unknown = Reflect.get(target, key, receiver);
                if (key === 'prototype' || typeof property !== 'function' || !Object.hasOwn(target, key)) {
                    return property;
                }
                return double(`${name}.${String(key)}`, property);
            },
        });
        doubles.add(proxy);
        return proxy;
    }

    return state;
});
/** `broken` turns the refusal into a no-op, without editing production source. */
const interlock = vi.hoisted(() => ({ broken: false }));

vi.mock('node:fs', async (importOriginal) => {
    const real = await importOriginal<typeof import('node:fs')>();
    const all: Record<string, unknown> = Object.fromEntries(
        Object.entries(real).map(([name, value]) => [
            name,
            typeof value === 'function' ? hostFolder.double(name, value) : value,
        ])
    );
    all.promises = hostFolder.double('promises', real.promises);
    all.default = all;
    return all;
});
vi.mock('node:fs/promises', async (importOriginal) => {
    const real = await importOriginal<typeof import('node:fs/promises')>();
    const all: Record<string, unknown> = Object.fromEntries(
        Object.entries(real).map(([name, value]) => [
            name,
            typeof value === 'function' ? hostFolder.double(`promises.${name}`, value) : value,
        ])
    );
    all.default = all;
    return all;
});
vi.mock('../listening/runner/hostInterlock.ts', async (importOriginal) => {
    const real = await importOriginal<typeof import('../listening/runner/hostInterlock.ts')>();
    return {
        ...real,
        refuseUnderTest: (action: string) => {
            if (!interlock.broken) {
                real.refuseUnderTest(action);
            }
        },
    };
});

// Each case calls a real default with no double injected: it must refuse before touching the host.
describe('the host interlock under Vitest', () => {
    // The doubles guard this literal; if the lock moved away from it, or an export is not doubled,
    // no case may run.
    beforeAll(async () => {
        expect(dirname(LIVE_CAPTURE_LOCK)).toBe(hostFolder.path);
        await assertFilesystemDoubled();
    });

    /** Each function export must be a double. */
    async function assertFilesystemDoubled(): Promise<void> {
        const sync = await import('node:fs');
        const asynchronous = await import('node:fs/promises');
        const bare = await import('fs');
        const modules: [string, object][] = [
            ['fs', sync],
            ['fs.default', sync.default],
            ['fs.promises', sync.promises],
            ['fs/promises', asynchronous],
            ['fs/promises.default', asynchronous.default],
            ['bare fs', bare],
        ];
        for (const [label, namespace] of modules) {
            const functions = Object.entries(namespace).filter(([, value]) => typeof value === 'function');
            expect(functions.length, label).toBeGreaterThan(0);
            for (const [name, value] of functions) {
                expect(hostFolder.doubles.has(value), `${label}.${name}`).toBe(true);
            }
        }
        expect(hostFolder.doubles.has(sync.realpathSync.native)).toBe(true);
    }

    afterEach(() => {
        for (const start of [execFile, execFileSync, spawn, spawnSync]) {
            expect(start).not.toHaveBeenCalled();
        }
        expect(hostFolder.calls).toEqual([]);
    });

    it('knows it is running under Vitest', () => {
        expect(underTest()).toBe(true);
    });

    it('refuses to read or switch the default audio device', async () => {
        expect(() => readDefaultDevice('output')).toThrow('refused under Vitest');
        expect(() => setDefaultOutput('BlackHole 2ch')).toThrow('refused under Vitest');
        await expect(readDefaultDeviceAsync('output')).rejects.toThrow('refused under Vitest');
    });

    it('refuses the host-wide live-capture lock', () => {
        expect(() => acquireLock(LIVE_CAPTURE_LOCK, 'interlock-spec')).toThrow('refused under Vitest');
    });

    it('records a call on the lock folder through functions the lock does not use', async () => {
        const { existsSync, statSync } = await import('node:fs');
        const { readFile } = await import('node:fs/promises');

        existsSync(LIVE_CAPTURE_LOCK);
        statSync(new URL(`file://${LIVE_CAPTURE_LOCK}`));
        await readFile(Buffer.from(LIVE_CAPTURE_LOCK));

        expect(hostFolder.calls).toEqual(['existsSync', 'statSync', 'promises.readFile']);
        hostFolder.calls.length = 0;
    });

    it('ends every lock file call in the doubles when the refusal is broken', () => {
        const holder = (pid: number) => `${JSON.stringify({ pid, startedAt: 'then', scenario: 'interlock-spec' })}\n`;
        let onLock = holder(999_999);
        hostFolder.answer = (name, paths) => {
            if (name === 'readFileSync') {
                return onLock;
            }
            if (name === 'linkSync' && paths.at(-1) === LIVE_CAPTURE_LOCK) {
                throw Object.assign(new Error('exists'), { code: 'EEXIST' });
            }
            return undefined;
        };
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        interlock.broken = true;
        try {
            // A stale lock takes the longest route: create, read, claim, re-read and rename.
            const held = acquireLock(LIVE_CAPTURE_LOCK, 'interlock-spec', () => false);
            onLock = holder(process.pid);
            held.release();
        } finally {
            interlock.broken = false;
            hostFolder.answer = () => undefined;
            vi.restoreAllMocks();
        }

        expect(hostFolder.calls).toEqual([
            'mkdirSync',
            'writeFileSync',
            'linkSync',
            'rmSync',
            'readFileSync',
            'writeFileSync',
            'linkSync',
            'rmSync',
            'readFileSync',
            'renameSync',
            'readFileSync',
            'unlinkSync',
        ]);
        hostFolder.calls.length = 0;
    });

    it('refuses to walk real locations through the real filesystem', () => {
        expect(() => snapshotLocations(['/Volumes/Development/does-not-matter'])).toThrow('refused under Vitest');
    });

    it('refuses to launch the app', async () => {
        await expect(launchApp('/lane', '/scope', '/tmp', () => undefined)).rejects.toThrow('refused under Vitest');
    });

    it('refuses to signal a process the test did not start, before any signal is sent', () => {
        const row = (pid: number, ppid: number) => ({ pid, ppid, pgid: pid, zombie: false });
        const host = () => [row(process.pid, 1), row(500, 1), row(501, process.pid)];

        expect(() => {
            assertSignalAllowed(500, host);
        }).toThrow('refused under Vitest');
        expect(() => {
            assertSignalAllowed(501, host);
        }).not.toThrow();
        expect(() => {
            assertSignalAllowed(999, host);
        }).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    });
});

describe('descendsFrom', () => {
    const rows = [
        { pid: 10, ppid: 1 },
        { pid: 20, ppid: 10 },
        { pid: 30, ppid: 20 },
        { pid: 40, ppid: 1 },
    ];

    it('follows parent ids up to the ancestor', () => {
        expect(descendsFrom(rows, 30, 10)).toBe(true);
        expect(descendsFrom(rows, 10, 10)).toBe(true);
    });

    it('rejects unrelated, unlisted and cyclic chains', () => {
        expect(descendsFrom(rows, 40, 10)).toBe(false);
        expect(descendsFrom(rows, 99, 10)).toBe(false);
        expect(
            descendsFrom(
                [
                    { pid: 5, ppid: 6 },
                    { pid: 6, ppid: 5 },
                ],
                5,
                10
            )
        ).toBe(false);
    });
});
