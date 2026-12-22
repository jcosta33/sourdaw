import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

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
 * Every call the lock makes on the host's lock folder ends here, reads included, so a broken
 * refusal cannot reach the real folder. Other paths go to the real filesystem.
 */
const hostFolder = vi.hoisted(
    (): {
        path: string;
        calls: string[];
        answer: (name: string, paths: readonly string[]) => unknown;
    } => ({
        path: '/Volumes/Development/.agents/artifacts/sourdaw/listening',
        calls: [],
        answer: () => undefined,
    })
);
/** `broken` turns the refusal into a no-op, without editing production source. */
const interlock = vi.hoisted(() => ({ broken: false }));

vi.mock('node:fs', async (importOriginal) => {
    const real = await importOriginal<typeof import('node:fs')>();
    function doubled<Call extends (...values: never[]) => unknown>(name: string, operation: Call) {
        const guarded = new Proxy(operation, {
            apply(target, self, args) {
                const paths = args.filter((value): value is string => typeof value === 'string');
                if (paths.some((path) => path === hostFolder.path || path.startsWith(`${hostFolder.path}/`))) {
                    hostFolder.calls.push(name);
                    return hostFolder.answer(name, paths);
                }
                return Reflect.apply(target, self, args);
            },
        });
        return vi.fn(guarded);
    }
    return {
        ...real,
        linkSync: doubled('link', real.linkSync),
        mkdirSync: doubled('mkdir', real.mkdirSync),
        readFileSync: doubled('read', real.readFileSync),
        renameSync: doubled('rename', real.renameSync),
        rmSync: doubled('rm', real.rmSync),
        unlinkSync: doubled('unlink', real.unlinkSync),
        writeFileSync: doubled('write', real.writeFileSync),
    };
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

    it('ends every lock file call in the doubles when the refusal is broken', () => {
        // Stops the case before it could reach the host if a double were missing.
        for (const operation of [linkSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync]) {
            expect(vi.isMockFunction(operation)).toBe(true);
        }
        expect(dirname(LIVE_CAPTURE_LOCK)).toBe(hostFolder.path);
        const holder = (pid: number) => `${JSON.stringify({ pid, startedAt: 'then', scenario: 'interlock-spec' })}\n`;
        let onLock = holder(999_999);
        hostFolder.answer = (name, paths) => {
            if (name === 'read') {
                return onLock;
            }
            if (name === 'link' && paths.at(-1) === LIVE_CAPTURE_LOCK) {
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
            'mkdir',
            'write',
            'link',
            'rm',
            'read',
            'write',
            'link',
            'rm',
            'read',
            'rename',
            'read',
            'unlink',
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
