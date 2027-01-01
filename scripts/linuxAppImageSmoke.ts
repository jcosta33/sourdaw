/**
 * What the direct AppImage smoke proves about Linux display servers: a launch
 * with no platform flag restarts itself on X11, and one with no X server to
 * reach stays on Wayland and says why a plugin editor cannot open. Also reads
 * the FUSE mount the running AppImage executes from.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readlink, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';

import { type Page } from 'playwright';

import { x11SocketPaths } from '../electron/x11ServerProbe.ts';

import { type Diagnostics } from './desktopLatencyDiagnostics.ts';
import { waitForVisibleLaunchScreen } from './desktopLatencyLaunch.ts';
import { type WaylandEnvironment } from './nestedWaylandCompositor.ts';
import {
    launchPackagedApp,
    verifyLaunchReachedBrowser,
    type PackagedApp,
    type PackagedLaunchOptions,
} from './packagedAppSession.ts';
import {
    harnessEnvironment,
    verifyNativePluginEditorRefused,
    verifyNativePluginScan,
} from './packagedHarnessPlugin.ts';

export const STARTUP_TIMEOUT_MS = 45_000;
/** Read by nothing: it only has to survive the restart, spaces and non-ASCII included. */
export const SMOKE_ARGUMENT = 'sourdaw smoke argument é';
/** The plugin editor embedding says this only on Wayland after the X server probe failed. */
export const NO_X_SERVER_REFUSAL = 'could not connect to an X server on this computer when it started';
/** The display server logs this just before it replaces the process. */
const RESTART_LINE = '[shell] restarting on X11 so plugin editors can open';
const X11_ARGUMENT = '--ozone-platform=x11';

export type BrowserProcess = {
    readonly pid: number;
    readonly commandLine: string;
    readonly environment: string;
};

/** The browser process as Chromium identifies it and as the OS reports it. */
export async function readBrowserProcess(page: Page): Promise<BrowserProcess> {
    const browser = page.context().browser();
    assert(browser !== null, 'expected a browser CDP connection to the packaged app');
    const session = await browser.newBrowserCDPSession();
    try {
        const { processInfo } = await session.send('SystemInfo.getProcessInfo');
        const pid = processInfo.find((process) => process.type === 'browser')?.id;
        assert(pid !== undefined && Number.isSafeInteger(pid) && pid > 0, 'CDP did not report a browser PID');
        return {
            pid,
            commandLine: await readFile(`/proc/${pid}/cmdline`, 'utf8'),
            // Only true of a process that did not restart: Chromium zeroes this block in a restarted one.
            environment: await readFile(`/proc/${pid}/environ`, 'utf8'),
        };
    } finally {
        await session.detach();
    }
}

export function waylandSession(compositor: WaylandEnvironment): Record<string, string> {
    return { XDG_SESSION_TYPE: 'wayland', ...compositor };
}

/** No platform flag: the app has to choose X11 by itself. */
export function automaticLaunchOptions(compositor: WaylandEnvironment): PackagedLaunchOptions {
    return { args: [SMOKE_ARGUMENT], env: waylandSession(compositor) };
}

export function fallbackLaunchOptions(compositor: WaylandEnvironment, display: string): PackagedLaunchOptions {
    return { env: { ...waylandSession(compositor), DISPLAY: display } };
}

// Chromium may rewrite its title into one space-separated string.
const commandLineWords = (commandLine: string): string[] => commandLine.split(/[\0 ]/u);

const holdsArgument = (commandLine: string, argument: string): boolean => {
    const entries = commandLine.replace(/\0+$/u, '').split('\0');
    if (entries.length > 1) {
        return entries.includes(argument);
    }
    return ` ${entries.join('')} `.includes(` ${argument} `);
};

export type AutomaticLaunchObservation = {
    readonly launch: PackagedLaunchOptions;
    readonly spawned: PackagedApp['spawned'];
    readonly browser: Pick<BrowserProcess, 'pid' | 'commandLine'>;
    readonly output: string;
};

/** That the launched process replaced itself with an X11 one, keeping its id and arguments. */
export function verifyRestartedOnX11({ launch, spawned, browser, output }: AutomaticLaunchObservation): void {
    const failure = (reason: string): string =>
        `the app did not restart on X11 as it should: ${reason}\n--- packaged app output ---\n${output.trim()}`;
    assert(
        !spawned.args.some((argument) => argument.includes('ozone-platform')),
        failure('the smoke passed a platform flag itself')
    );
    const flags = commandLineWords(browser.commandLine).filter((word) => word === X11_ARGUMENT).length;
    assert(
        flags === 1,
        failure(
            `the browser command line holds ${X11_ARGUMENT} ${String(flags)} times, not once: ${JSON.stringify(browser.commandLine)}`
        )
    );
    assert(
        browser.pid === spawned.pid,
        failure(`the browser process is ${String(browser.pid)}, but the smoke spawned ${String(spawned.pid)}`)
    );
    for (const argument of launch.args ?? []) {
        assert(
            holdsArgument(browser.commandLine, argument),
            failure(`the argument ${JSON.stringify(argument)} did not survive: ${JSON.stringify(browser.commandLine)}`)
        );
    }
    assert(
        output.split('\n').some((line) => line.includes(RESTART_LINE) && line.includes('--ozone-platform=wayland')),
        failure('the output has no restart line naming --ozone-platform=wayland')
    );
}

/** The size of the browser process environment block and how much of it survives, without any of its contents. */
export function describeEnvironmentBlock(block: Buffer): string {
    const kept = block.filter((byte) => byte !== 0).length;
    return `restarted process /proc environ: ${String(block.length)} bytes, ${String(kept)} not zero`;
}

export async function verifyAutomaticStartup(app: PackagedApp, launch: PackagedLaunchOptions): Promise<void> {
    const browser = await readBrowserProcess(app.page);
    process.stdout.write(`${describeEnvironmentBlock(await readFile(`/proc/${browser.pid}/environ`))}\n`);
    verifyRestartedOnX11({ launch, spawned: app.spawned, browser, output: app.output() });
}

/**
 * That the restarted process kept the session it was launched with. The
 * restarted process no longer exposes its environment, so the harness loaded
 * into that process reports it.
 */
export function verifySessionSurvivedRestart(launch: PackagedLaunchOptions, pid: number, output: string): void {
    const entries = harnessEnvironment(output, pid);
    assert(
        entries.length > 0,
        `the harness printed nothing for process ${String(pid)}, so ${Object.keys(launch.env ?? {}).join(', ')} cannot be confirmed`
    );
    verifyLaunchReachedBrowser({ env: launch.env }, { commandLine: '', environment: entries.join('\0') });
}

/** That a launch with no reachable X server kept the platform Chromium chose. */
export function verifyStayedOnWayland(launch: PackagedLaunchOptions, browser: BrowserProcess): void {
    assert(
        !commandLineWords(browser.commandLine).includes(X11_ARGUMENT),
        `the app restarted on X11 although DISPLAY names no X server: ${JSON.stringify(browser.commandLine)}`
    );
    verifyLaunchReachedBrowser(launch, browser);
}

export function acceptsConnection(path: string): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = createConnection({ path });
        const settle = (accepted: boolean): void => {
            socket.destroy();
            resolve(accepted);
        };
        socket.once('connect', () => settle(true));
        socket.once('error', () => settle(false));
    });
}

/** A local `DISPLAY` value that has no socket file and no listener. */
export async function findDisplayWithoutServer(
    socketPaths: (display: string) => readonly string[] = x11SocketPaths,
    accepts: (path: string) => Promise<boolean> = acceptsConnection
): Promise<string> {
    for (let number = 90; number < 100; number += 1) {
        const paths = socketPaths(String(number));
        // A name that starts with NUL is abstract: it has no file, only a listener.
        const hasFile = paths.some((path) => !path.startsWith('\0') && existsSync(path));
        const listeners = await Promise.all(paths.map(accepts));
        if (!hasFile && !listeners.includes(true)) {
            return `:${String(number)}`;
        }
    }
    throw new Error('every display from :90 to :99 has a socket file or a listener');
}

/** The launch with no X server. Returns the time from spawn to the first page. */
export async function verifyFallbackLaunch(
    binary: string,
    scratch: string,
    pluginPath: string,
    diagnostics: Diagnostics,
    compositor: WaylandEnvironment
): Promise<number> {
    const launch = fallbackLaunchOptions(compositor, await findDisplayWithoutServer());
    const app = await launchPackagedApp(binary, join(scratch, 'fallback-profile'), diagnostics, scratch, launch);
    try {
        await waitForVisibleLaunchScreen(app.page, STARTUP_TIMEOUT_MS);
        verifyStayedOnWayland(launch, await readBrowserProcess(app.page));
        const pluginId = await verifyNativePluginScan(app.page, pluginPath);
        await verifyNativePluginEditorRefused(app.page, pluginId, NO_X_SERVER_REFUSAL);
    } finally {
        try {
            await app.quit();
        } finally {
            process.stdout.write(`\n--- packaged app output (fallback launch) ---\n${app.output().trim()}\n`);
        }
    }
    return app.firstPageMs;
}

export type AppImageMount = {
    executable: string;
    appDir: string;
    appImage: string | undefined;
    filesystem: string;
};

export function verifyAppImageMount(expectedAppImage: string, observed: AppImageMount): string {
    assert.equal(observed.appImage, expectedAppImage, 'browser APPIMAGE does not identify the copied package');
    assert(
        isAbsolute(observed.appDir) && dirname(observed.executable) === observed.appDir,
        'browser executable did not run from its AppImage mount root'
    );
    assert.match(observed.filesystem, /^fuse(?:\.[\w.-]+)?$/u, 'browser mount must use FUSE');
    return observed.filesystem;
}

/** APPDIR and APPIMAGE as the harness loaded into process `pid` read them. */
export function readAppImageEnvironment(pid: number, output: string): Pick<AppImageMount, 'appDir' | 'appImage'> {
    const entries = harnessEnvironment(output, pid);
    const valueOf = (name: string): string | undefined =>
        entries.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
    const appDir = valueOf('APPDIR');
    assert(
        appDir !== undefined && isAbsolute(appDir),
        `browser APPDIR must identify an absolute mount root, as the harness reports it for process ${String(pid)}`
    );
    return { appDir, appImage: valueOf('APPIMAGE') };
}

/** The executable the running browser was started from, and the filesystem it is mounted on. */
export async function readMountedAppImage(
    pid: number,
    output: string,
    artifact: string
): Promise<{ filesystem: string; executable: string }> {
    const executable = await readlink(`/proc/${pid}/exe`);
    const { appDir, appImage } = readAppImageEnvironment(pid, output);
    const filesystem = execFileSync(
        'findmnt',
        ['--task', String(pid), '--noheadings', '--raw', '--output', 'FSTYPE', '--mountpoint', appDir],
        { encoding: 'utf8', timeout: 5000 }
    ).trim();
    const observedFilesystem = verifyAppImageMount(await realpath(artifact), {
        executable,
        appDir,
        appImage,
        filesystem,
    });
    return { filesystem: observedFilesystem, executable };
}
