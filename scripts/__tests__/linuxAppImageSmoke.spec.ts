import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startOnX11WhenPossible } from '../../electron/linuxDisplayServer';
import { pluginEditorEmbeddingRefusal } from '../../electron/pluginEditorEmbedding';
import {
    acceptsConnection,
    automaticLaunchOptions,
    describeEnvironmentBlock,
    fallbackLaunchOptions,
    findDisplayWithoutServer,
    NO_X_SERVER_REFUSAL,
    readAppImageEnvironment,
    SMOKE_ARGUMENT,
    verifyAppImageMount,
    verifyRestartedOnX11,
    verifySessionSurvivedRestart,
    verifyStayedOnWayland,
    type AutomaticLaunchObservation,
} from '../linuxAppImageSmoke';
import { confirmsHarnessEmbedding, verifyEditorRefusal } from '../packagedHarnessPlugin';

const compositor = { WAYLAND_DISPLAY: 'sourdaw-smoke', XDG_RUNTIME_DIR: '/tmp/sd-wl-abc' };
const environment = 'XDG_SESSION_TYPE=wayland\0WAYLAND_DISPLAY=sourdaw-smoke\0XDG_RUNTIME_DIR=/tmp/sd-wl-abc\0';
const launch = automaticLaunchOptions(compositor);
const spawnedArgs = ['--remote-debugging-port=9222', '--user-data-dir=/tmp/profile', SMOKE_ARGUMENT];

/** What the app's own startup rule logs and hands to `execve` for the launch the smoke makes. */
async function restartAsTheAppDoes(): Promise<{ argv: readonly string[]; log: string }> {
    let argv: readonly string[] = [];
    const logged: string[] = [];
    const startup = startOnX11WhenPossible({
        platform: 'linux',
        ozonePlatform: () => 'wayland',
        argv: ['/tmp/.mount/sourdaw', ...spawnedArgs],
        env: {},
        execPath: '/tmp/.mount/sourdaw',
        isExecutable: () => true,
        execve: (_file, args) => {
            argv = args;
        },
        probe: () => Promise.resolve(true),
        log: (message) => logged.push(message),
    });
    if (startup.kind === 'pending') {
        await startup.restart();
    }
    return { argv, log: `${logged.join('\n')}\n` };
}

async function restarted(): Promise<AutomaticLaunchObservation> {
    const { argv, log } = await restartAsTheAppDoes();
    return {
        launch,
        spawned: { pid: 4321, args: spawnedArgs },
        browser: { pid: 4321, commandLine: `${argv.join('\0')}\0` },
        output: log,
    };
}

/** The bytes `crates/sourdaw-harness-tone/src/report.rs` writes for each entry. */
const harnessLines = (pid: number, entries: readonly string[]): string =>
    entries.map((entry) => `\n[harness-tone] process ${String(pid)} has ${entry}\n`).join('');

const sessionEntries = ['WAYLAND_DISPLAY=sourdaw-smoke', 'XDG_SESSION_TYPE=wayland', 'XDG_RUNTIME_DIR=/tmp/sd-wl-abc'];

describe('the automatic launch', () => {
    it('passes no platform flag, only the Wayland session and the argument that must survive', () => {
        expect(launch).toEqual({
            args: ['sourdaw smoke argument é'],
            env: { XDG_SESSION_TYPE: 'wayland', ...compositor },
        });
    });

    it('accepts the restart the app itself performs', async () => {
        const observed = await restarted();

        expect(() => verifyRestartedOnX11(observed)).not.toThrow();
    });

    it('accepts a command line rewritten into one space-separated title', async () => {
        const observed = await restarted();
        const commandLine = observed.browser.commandLine.replaceAll('\0', ' ');

        expect(() =>
            verifyRestartedOnX11({ ...observed, browser: { ...observed.browser, commandLine } })
        ).not.toThrow();
    });

    it('says the app did not restart on X11, with its output, when the process stayed as spawned', async () => {
        const observed = await restarted();
        const commandLine = `${['/tmp/.mount/sourdaw', ...spawnedArgs].join('\0')}\0`;

        expect(() =>
            verifyRestartedOnX11({
                ...observed,
                browser: { ...observed.browser, commandLine },
                output: '[shell] staying on Wayland: this runtime cannot replace its process\n',
            })
        ).toThrow(/did not restart on X11[\s\S]*0 times[\s\S]*cannot replace its process/u);
    });

    it.each([
        [
            'a second platform flag',
            (seen: AutomaticLaunchObservation) => ({
                ...seen,
                browser: { ...seen.browser, commandLine: `${seen.browser.commandLine}--ozone-platform=x11\0` },
            }),
            '2 times',
        ],
        [
            'another process id',
            (seen: AutomaticLaunchObservation) => ({ ...seen, browser: { ...seen.browser, pid: 4400 } }),
            'the browser process is 4400',
        ],
        [
            'an argument split at its spaces',
            (seen: AutomaticLaunchObservation) => ({
                ...seen,
                browser: {
                    ...seen.browser,
                    commandLine: seen.browser.commandLine.replace(SMOKE_ARGUMENT, SMOKE_ARGUMENT.replaceAll(' ', '\0')),
                },
            }),
            'did not survive',
        ],
        ['no restart line', (seen: AutomaticLaunchObservation) => ({ ...seen, output: 'ready\n' }), 'no restart line'],
        [
            'a platform flag from the smoke itself',
            (seen: AutomaticLaunchObservation) => ({
                ...seen,
                spawned: { ...seen.spawned, args: [...spawnedArgs, '--ozone-platform=x11'] },
            }),
            'passed a platform flag itself',
        ],
    ])('rejects %s', async (_name, broken, reason) => {
        const observed = await restarted();

        expect(() => verifyRestartedOnX11(broken(observed))).toThrow(reason);
    });
});

describe('the session after the restart', () => {
    const verify = (output: string): void => verifySessionSurvivedRestart(launch, 4321, output);

    it('accepts every launch variable as the harness in the browser process reads it', () => {
        const output = `booting\n${harnessLines(4321, ['DISPLAY=:99', ...sessionEntries])}`;

        expect(() => verify(output)).not.toThrow();
    });

    it('rejects a lost Wayland socket name, even when another process still has it', () => {
        const output = `${harnessLines(4321, sessionEntries.slice(1))}${harnessLines(99, sessionEntries)}`;

        expect(() => verify(output)).toThrow('running without WAYLAND_DISPLAY=sourdaw-smoke');
    });

    it.each([
        ['only another process reported', harnessLines(43210, sessionEntries)],
        ['the harness reported nothing', 'booting\nready\n'],
    ])('names the variables it cannot confirm when %s', (_name, output) => {
        expect(() => verify(output)).toThrow(
            'the harness printed nothing for process 4321, so XDG_SESSION_TYPE, WAYLAND_DISPLAY, XDG_RUNTIME_DIR cannot be confirmed'
        );
    });

    it('still hears the editor embed after the environment lines', () => {
        const output = `${harnessLines(4321, sessionEntries)}\n[harness-tone] editor embedded in parent 0x2e00004\n`;

        expect(confirmsHarnessEmbedding(output)).toBe(true);
        expect(() => verify(output)).not.toThrow();
    });

    it('does not take the environment lines for an embedded editor', () => {
        expect(confirmsHarnessEmbedding(harnessLines(4321, sessionEntries))).toBe(false);
    });
});

describe('the mounted AppImage', () => {
    const appImage = '/tmp/sourdaw package/Sourdaw-0.1.0.AppImage';
    const appDir = '/tmp/.mount_SourdaAbC123';

    it('accepts the mount a real run shows, with APPDIR and APPIMAGE from the browser process', () => {
        const output = `${harnessLines(99, ['APPDIR=/tmp/squashfs-root', 'APPIMAGE=/tmp/other.AppImage'])}${harnessLines(
            4321,
            [`APPDIR=${appDir}`, `APPIMAGE=${appImage}`]
        )}`;
        const observed = {
            executable: `${appDir}/sourdaw`,
            filesystem: 'fuse.Sourdaw-0.1.0.AppImage',
            ...readAppImageEnvironment(4321, output),
        };

        expect(verifyAppImageMount(appImage, observed)).toBe('fuse.Sourdaw-0.1.0.AppImage');
    });

    it('rejects a browser process whose harness reported no APPDIR', () => {
        const output = harnessLines(99, [`APPDIR=${appDir}`]);

        expect(() => readAppImageEnvironment(4321, output)).toThrow('browser APPDIR');
    });
});

describe('describeEnvironmentBlock', () => {
    it('counts the bytes and those not zero, and shows none of them', () => {
        expect(describeEnvironmentBlock(Buffer.from('A=secret\0\0\0'))).toBe(
            'restarted process /proc environ: 11 bytes, 8 not zero'
        );
        expect(describeEnvironmentBlock(Buffer.alloc(2310))).toBe(
            'restarted process /proc environ: 2310 bytes, 0 not zero'
        );
    });
});

describe('the fallback launch', () => {
    const fallback = fallbackLaunchOptions(compositor, ':93');
    const commandLine = '/tmp/.mount/sourdaw\0--user-data-dir=/tmp/profile\0';
    const fallbackEnvironment = `${environment}DISPLAY=:93\0`;

    it('passes no flag and points DISPLAY at the dead display', () => {
        expect(fallback).toEqual({ env: { XDG_SESSION_TYPE: 'wayland', ...compositor, DISPLAY: ':93' } });
    });

    it('accepts a browser that stayed on Wayland with that environment', () => {
        expect(() =>
            verifyStayedOnWayland(fallback, { pid: 1, commandLine, environment: fallbackEnvironment })
        ).not.toThrow();
    });

    it('rejects a browser that restarted on X11 anyway', () => {
        expect(() =>
            verifyStayedOnWayland(fallback, {
                pid: 1,
                commandLine: `${commandLine}--ozone-platform=x11\0`,
                environment: fallbackEnvironment,
            })
        ).toThrow('although DISPLAY names no X server');
    });

    it('rejects a browser that kept the live display', () => {
        expect(() =>
            verifyStayedOnWayland(fallback, { pid: 1, commandLine, environment: `${environment}DISPLAY=:99\0` })
        ).toThrow('DISPLAY=:93');
    });

    it('expects the sentence the app gives when its X server probe failed, and no other refusal', () => {
        const refusal = (reason: 'no-x-server' | 'restart-not-possible') =>
            pluginEditorEmbeddingRefusal('linux', 'wayland', { reason });

        expect(refusal('no-x-server')).toContain(NO_X_SERVER_REFUSAL);
        expect(refusal('restart-not-possible')).not.toContain(NO_X_SERVER_REFUSAL);
    });

    it('accepts an editor refused for that reason', () => {
        const error = new Error(`Error invoking remote method: ${NO_X_SERVER_REFUSAL}.`);

        expect(() => verifyEditorRefusal({ error }, NO_X_SERVER_REFUSAL)).not.toThrow();
    });

    it('rejects an editor that opened', () => {
        expect(() => verifyEditorRefusal({ reply: { is_open: true } }, NO_X_SERVER_REFUSAL)).toThrow(
            '{"is_open":true} instead of refusing'
        );
    });

    it('rejects an editor that failed for another reason', () => {
        expect(() => verifyEditorRefusal({ error: new Error('no instance') }, NO_X_SERVER_REFUSAL)).toThrow(
            'no instance'
        );
    });
});

describe('findDisplayWithoutServer', () => {
    const cleanups: (() => Promise<void> | void)[] = [];

    afterEach(async () => {
        for (const cleanUp of cleanups.splice(0).reverse()) {
            await cleanUp();
        }
    });

    const temporaryFolder = (): string => {
        const root = mkdtempSync('/tmp/sd-x-');
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        return root;
    };

    it('passes over a display with a socket file, then one with only a listener', async () => {
        const root = temporaryFolder();
        writeFileSync(join(root, 'file-90'), '');

        // Display 91 has a listener and no file, as an abstract socket name does.
        const display = findDisplayWithoutServer(
            (number) => [join(root, `file-${number}`)],
            (path) => Promise.resolve(path === join(root, 'file-91'))
        );

        await expect(display).resolves.toBe(':92');
    });

    it('fails when every candidate is taken', async () => {
        const root = temporaryFolder();
        writeFileSync(join(root, 'taken'), '');

        await expect(findDisplayWithoutServer(() => [join(root, 'taken')])).rejects.toThrow('from :90 to :99');
    });

    it('hears a listener on a real socket and nothing where none is', async () => {
        const root = temporaryFolder();
        const server = createServer((socket) => socket.destroy());
        await new Promise<void>((resolve) => server.listen(join(root, 'live'), () => resolve()));
        cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

        await expect(acceptsConnection(join(root, 'live'))).resolves.toBe(true);
        await expect(acceptsConnection(join(root, 'absent'))).resolves.toBe(false);
    });
});
