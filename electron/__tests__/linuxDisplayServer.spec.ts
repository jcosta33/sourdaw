import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    processDisplayServerHost,
    startOnX11WhenPossible,
    type DisplayServerHost,
    type DisplayServerStartup,
} from '../linuxDisplayServer.js';
import { probeX11Server } from '../x11ServerProbe.js';

vi.mock('../x11ServerProbe.js', () => ({ probeX11Server: vi.fn(() => Promise.resolve(true)) }));

const EXEC_PATH = '/tmp/.mount/sourdaw';

const host = (overrides: Partial<DisplayServerHost> = {}) => {
    const execve = vi.fn<NonNullable<DisplayServerHost['execve']>>();
    const probe = vi.fn<DisplayServerHost['probe']>(() => Promise.resolve(true));
    const log = vi.fn<DisplayServerHost['log']>();
    const defaults: DisplayServerHost = {
        platform: 'linux',
        ozonePlatform: () => 'wayland',
        argv: [EXEC_PATH],
        env: { DISPLAY: ':0' },
        execPath: EXEC_PATH,
        isExecutable: () => true,
        execve,
        probe,
        log,
    };
    return { host: { ...defaults, ...overrides }, execve, probe, log };
};

const settle = async (startup: DisplayServerStartup) =>
    startup.kind === 'pending' ? await startup.restart() : startup.stay;

// How Node presents a name that is not UTF-8: only `Reflect.ownKeys` lists it.
const envWithMangledName = (): NodeJS.ProcessEnv =>
    Object.defineProperty({ DISPLAY: ':0' }, 'NA\uFFFDME', { value: 'value', enumerable: false });

describe('startOnX11WhenPossible', () => {
    it('replaces the process with the same program on X11, keeping arguments and environment', async () => {
        const env = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' };
        const argv = [EXEC_PATH, '--no-sandbox', '/music/a song.sourdaw', '--', '--ozone-platform=wayland'];
        const subject = host({ env, argv });

        await settle(startOnX11WhenPossible(subject.host));

        expect(subject.probe).toHaveBeenCalledExactlyOnceWith(env);
        expect(subject.execve).toHaveBeenCalledExactlyOnceWith(
            EXEC_PATH,
            [
                EXEC_PATH,
                '--ozone-platform=x11',
                '--no-sandbox',
                '/music/a song.sourdaw',
                '--',
                '--ozone-platform=wayland',
            ],
            env
        );
        expect(subject.execve.mock.calls[0]?.[2]).toBe(env);
    });

    it('says why it restarts and how to keep Wayland before it replaces the process', async () => {
        const subject = host();

        await settle(startOnX11WhenPossible(subject.host));

        expect(subject.log).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(/restarting on X11 so plugin editors can open.*--ozone-platform=wayland/u)
        );
        expect(subject.log.mock.invocationCallOrder[0]).toBeLessThan(subject.execve.mock.invocationCallOrder[0] ?? 0);
    });

    it.each([
        { case: 'macOS', overrides: { platform: 'darwin' } },
        { case: 'Windows', overrides: { platform: 'win32' } },
        { case: 'Linux already on X11', overrides: { ozonePlatform: () => 'x11' } },
    ] as const)('leaves $case alone without probing', ({ overrides }) => {
        const subject = host(overrides);

        expect(startOnX11WhenPossible(subject.host)).toEqual({ kind: 'settled', stay: undefined });
        expect(subject.probe).not.toHaveBeenCalled();
        expect(subject.execve).not.toHaveBeenCalled();
    });

    it('does not ask Chromium for its platform outside Linux', () => {
        const ozonePlatform = vi.fn(() => 'wayland');

        startOnX11WhenPossible(host({ platform: 'darwin', ozonePlatform }).host);

        expect(ozonePlatform).not.toHaveBeenCalled();
    });

    it.each([
        { passed: ['--ozone-platform=wayland'], platformArgument: 'wayland' },
        { passed: ['-ozone-platform=wayland'], platformArgument: 'wayland' },
        { passed: ['--ozone-platform=auto'], platformArgument: 'auto' },
        { passed: ['--ozone-platform'], platformArgument: '' },
        { passed: ['--ozone-platform', 'x11'], platformArgument: '' },
        { passed: ['--ozone-platform=x11', '--ozone-platform=wayland'], platformArgument: 'wayland' },
    ])('keeps the platform the user passed as $passed', ({ passed, platformArgument }) => {
        const subject = host({ argv: [EXEC_PATH, ...passed] });

        expect(startOnX11WhenPossible(subject.host)).toEqual({
            kind: 'settled',
            stay: { reason: 'user-chose', platformArgument },
        });
        expect(subject.probe).not.toHaveBeenCalled();
    });

    it.each([
        { passed: ['--', '--ozone-platform=wayland'] },
        { passed: ['--ozone-platform-hint=wayland'] },
        { passed: ['---ozone-platform=wayland'] },
        { passed: ['ozone-platform=wayland'] },
    ])('does not read $passed as a platform the user passed', ({ passed }) => {
        const subject = host({ argv: [EXEC_PATH, ...passed] });

        expect(startOnX11WhenPossible(subject.host).kind).toBe('pending');
    });

    it('stays on Wayland and says so when no X server answers', async () => {
        const subject = host({ probe: () => Promise.resolve(false) });

        await expect(settle(startOnX11WhenPossible(subject.host))).resolves.toEqual({ reason: 'no-x-server' });

        expect(subject.execve).not.toHaveBeenCalled();
        expect(subject.log).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('could not connect to a local X server')
        );
    });

    it.each([
        { obstacle: 'no execve', overrides: { execve: undefined } },
        { obstacle: 'a program that is not executable', overrides: { isExecutable: () => false } },
        { obstacle: 'an argument that is not UTF-8', overrides: { argv: [EXEC_PATH, '/music/\uFFFD.sourdaw'] } },
        { obstacle: 'an environment value that is not UTF-8', overrides: { env: { DISPLAY: ':0', NAME: '\uFFFD' } } },
        { obstacle: 'an environment name that is not UTF-8', overrides: { env: envWithMangledName() } },
    ])('stays on Wayland and says so with $obstacle', async ({ overrides }) => {
        const subject = host(overrides);

        await expect(settle(startOnX11WhenPossible(subject.host))).resolves.toEqual({
            reason: 'restart-not-possible',
        });

        expect(subject.execve).not.toHaveBeenCalled();
        expect(subject.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('staying on Wayland'));
    });

    it('stays on Wayland and logs the cause when Node rejects the restart before attempting it', async () => {
        const subject = host({
            execve: () => {
                throw new TypeError('invalid argument');
            },
        });

        await expect(settle(startOnX11WhenPossible(subject.host))).resolves.toEqual({
            reason: 'restart-not-possible',
        });

        expect(subject.log).toHaveBeenLastCalledWith(expect.stringContaining('invalid argument'));
    });
});

describe('processDisplayServerHost', () => {
    it('reads this process and probes with the environment it is given', async () => {
        const subject = processDisplayServerHost(() => 'wayland');

        expect(subject.argv).toBe(process.argv);
        expect(subject.env).toBe(process.env);
        await expect(subject.probe(subject.env)).resolves.toBe(true);
        expect(vi.mocked(probeX11Server).mock.calls[0]?.[0].env).toBe(process.env);
    });

    it('tells an executable file from one that is not', () => {
        const directory = mkdtempSync(join(tmpdir(), 'display-host-'));
        try {
            const program = join(directory, 'program');
            const document = join(directory, 'document');
            writeFileSync(program, '');
            chmodSync(program, 0o755);
            writeFileSync(document, '');
            chmodSync(document, 0o644);
            const { isExecutable } = processDisplayServerHost(() => 'wayland');

            expect(isExecutable(program)).toBe(true);
            expect(isExecutable(document)).toBe(false);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});
