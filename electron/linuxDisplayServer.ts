/**
 * The one rule for which Linux display server Sourdaw runs on. Plugin editors
 * embed into X11 windows only, so when Chromium chose Wayland by itself and an
 * X server answers, Sourdaw replaces its own process with the same program on
 * X11. Removing the shell's call to this rule turns it off.
 */
import { accessSync, constants } from 'node:fs';

import { probeX11Server } from './x11ServerProbe.js';

/** Why Sourdaw is running on Wayland, where plugin editors cannot open. */
export type WaylandStay =
    | { readonly reason: 'user-chose'; readonly platformArgument: string }
    | { readonly reason: 'no-x-server' }
    | { readonly reason: 'restart-not-possible' };

export type DisplayServerHost = {
    readonly platform: NodeJS.Platform;
    /** The Ozone platform Chromium reports, read only on Linux. */
    readonly ozonePlatform: () => string;
    readonly argv: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly execPath: string;
    readonly isExecutable: (path: string) => boolean;
    readonly execve: ((file: string, args: readonly string[], env: NodeJS.ProcessEnv) => void) | undefined;
    readonly probe: (env: NodeJS.ProcessEnv) => Promise<boolean>;
    readonly log: (message: string) => void;
};

/**
 * Settled at once, or pending an X server probe. The split lets the caller
 * await only when there is something to wait for.
 */
export type DisplayServerStartup =
    | { readonly kind: 'settled'; readonly stay: WaylandStay | undefined }
    | { readonly kind: 'pending'; readonly restart: () => Promise<WaylandStay | undefined> };

const X11_ARGUMENT = '--ozone-platform=x11';

// Chromium takes one or two dashes, stops reading switches at a bare `--`, and
// lets the last of repeated switches win.
const passedOzonePlatform = (argv: readonly string[]): string | undefined => {
    let passed: string | undefined;
    for (const argument of argv.slice(1)) {
        if (argument === '--') {
            break;
        }
        const match = argument.match(/^--?ozone-platform(?:=(.*))?$/su);
        if (match !== null) {
            passed = match[1] ?? '';
        }
    }
    return passed;
};

// Node decodes bytes that are not UTF-8 to U+FFFD, so handing such a string to
// the new process would change it.
const isIntact = (value: string | undefined): boolean => value === undefined || !value.includes('\uFFFD');

const restartOnX11 = async (host: DisplayServerHost): Promise<WaylandStay | undefined> => {
    const stay = (reason: 'no-x-server' | 'restart-not-possible', detail: string): WaylandStay => {
        host.log(`[shell] staying on Wayland, so plugin editors cannot open: ${detail}`);
        return { reason };
    };

    try {
        if (!(await host.probe(host.env))) {
            return stay('no-x-server', 'could not connect to a local X server');
        }
        const { execve, execPath, argv, env } = host;
        if (execve === undefined) {
            return stay('restart-not-possible', 'this runtime cannot replace its process');
        }
        if (!host.isExecutable(execPath)) {
            return stay('restart-not-possible', `${execPath} is not executable`);
        }
        // Node leaves a mangled name out of `Object.keys`, but not out of `Reflect.ownKeys`.
        const names = Reflect.ownKeys(env).filter((key) => typeof key === 'string');
        if (![...argv, ...names, ...Object.values(env)].every(isIntact)) {
            return stay('restart-not-possible', 'an argument or environment entry is not valid UTF-8');
        }
        host.log(
            '[shell] restarting on X11 so plugin editors can open. ' +
                'If Sourdaw does not open, start it with --ozone-platform=wayland to keep Wayland.'
        );
        execve(execPath, [execPath, X11_ARGUMENT, ...argv.slice(1)], env);
        return undefined;
    } catch (error: unknown) {
        // Of `execve`'s failures, only those Node raises before the system call arrive here: Node 24
        // aborts the process when the kernel refuses the exec.
        return stay('restart-not-possible', error instanceof Error ? error.message : String(error));
    }
};

export const startOnX11WhenPossible = (host: DisplayServerHost): DisplayServerStartup => {
    if (host.platform !== 'linux' || host.ozonePlatform() !== 'wayland') {
        return { kind: 'settled', stay: undefined };
    }
    const platformArgument = passedOzonePlatform(host.argv);
    if (platformArgument !== undefined) {
        return { kind: 'settled', stay: { reason: 'user-chose', platformArgument } };
    }
    return { kind: 'pending', restart: () => restartOnX11(host) };
};

const isExecutableFile = (path: string): boolean => {
    try {
        accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
};

/** This process, as the rule above reads it. */
export const processDisplayServerHost = (ozonePlatform: () => string): DisplayServerHost => ({
    platform: process.platform,
    ozonePlatform,
    argv: process.argv,
    env: process.env,
    execPath: process.execPath,
    isExecutable: isExecutableFile,
    execve: process.execve?.bind(process),
    probe: (env) => probeX11Server({ env }),
    log: (message) => console.info(message),
});
