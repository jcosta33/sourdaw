import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { _electron, type ElectronApplication, type Page } from 'playwright';

import { stripPayloadOverrides } from '../../packagedAppSession';

import { findSpawnedChild, watchForSpawn } from './appProcessTree';
import { HarnessError, logIgnored } from './harnessError';
import { refuseUnderTest } from './hostInterlock';

const LAUNCH_TIMEOUT_MS = 60_000;
const QUIT_GRACE_MS = 15_000;
const SCOPE_NAMESPACE = '.sourdaw-native-runtime-scopes-v1';
/** Variables that would select the dev server, a different binary, or a plain Node run. */
const REMOVED_ENV = ['SOURDAW_DESKTOP_DEV', 'SOURDAW_DEV_SERVER_URL', 'ELECTRON_RUN_AS_NODE'] as const;

export type AppSession = {
    app: ElectronApplication;
    page: Page;
    pid: number;
    /** Where the app was told to keep everything it writes. */
    scopeRoot: string;
    droppedEnv: string[];
};

/**
 * `<area>/.sourdaw-native-runtime-scopes-v1/<uuid>`, mode 0700, canonical:
 * `electron/runtimeScope.ts` refuses anything else.
 */
export function createRuntimeScope(area: string): string {
    mkdirSync(area, { recursive: true });
    const namespace = join(realpathSync(area), SCOPE_NAMESPACE);
    mkdirSync(namespace, { recursive: true, mode: 0o700 });
    const scope = join(namespace, randomUUID());
    mkdirSync(scope, { mode: 0o700 });
    return scope;
}

function childEnvironment(scopeRoot: string, tmpdir: string): { env: NodeJS.ProcessEnv; dropped: string[] } {
    const stripped = stripPayloadOverrides(process.env);
    // `stripPayloadOverrides` already returns a copy, so editing it leaves `process.env` alone.
    const { env } = stripped;
    const dropped = [...stripped.dropped];
    for (const key of REMOVED_ENV) {
        if (env[key] !== undefined) {
            dropped.push(key);
            delete env[key];
        }
    }
    env.SOURDAW_DESKTOP_RUNTIME_SCOPE_ROOT = scopeRoot;
    env.TMPDIR = tmpdir;
    return { env, dropped };
}

const KEEP_NAMES_HELPER = 'globalThis.__name = globalThis.__name ?? ((target) => target);';

/**
 * `tsx` compiles with esbuild's keepNames, which wraps named functions in `__name(...)`.
 * Playwright serializes such functions into the renderer, where that helper does not exist.
 * The shipped drives run under plain `node`; this runner runs under `tsx` like `pnpm listen`.
 */
async function provideKeepNamesHelper(page: Page): Promise<void> {
    await page.addInitScript(KEEP_NAMES_HELPER);
    await page.evaluate(KEEP_NAMES_HELPER);
}

/**
 * Launches the lane's unpackaged build (never the shipped app) against an isolated scope.
 * `onSpawned` receives the pid as soon as the process exists: a poll finds the spawned
 * child before Playwright's launch resolves, so a launch that times out, throws or is
 * interrupted still leaves the caller able to stop the tree. The caller marks the launch
 * as started before calling, so a pid that was never learned counts as unconfirmed.
 */
export async function launchApp(
    lane: string,
    scopeRoot: string,
    tmpdir: string,
    onSpawned: (pid: number) => void
): Promise<AppSession> {
    refuseUnderTest('Launching the app');
    mkdirSync(tmpdir, { recursive: true });
    const executablePath: unknown = createRequire(import.meta.url)('electron');
    if (typeof executablePath !== 'string') {
        throw new HarnessError('The electron package did not resolve to an executable path.');
    }
    const { env, dropped } = childEnvironment(scopeRoot, tmpdir);
    const mainScript = appMainScript(lane);
    const stopWatching = watchForSpawn(mainScript, onSpawned);
    let app: ElectronApplication;
    try {
        app = await _electron.launch({
            executablePath,
            args: [mainScript],
            cwd: lane,
            env: Object.fromEntries(
                Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
            ),
            timeout: LAUNCH_TIMEOUT_MS,
        });
    } catch (error) {
        // One last look in case the launch failed between two polls.
        const spawned = findSpawnedChild(mainScript);
        if (spawned !== null) {
            onSpawned(spawned);
        }
        throw error;
    } finally {
        stopWatching();
    }
    const pid = app.process().pid;
    if (pid === undefined) {
        await app.close();
        throw new HarnessError('The launched app has no process id.');
    }
    onSpawned(pid);
    const page = await app.firstWindow({ timeout: LAUNCH_TIMEOUT_MS });
    await provideKeepNamesHelper(page);
    return { app, page, pid, scopeRoot, droppedEnv: dropped };
}

/** The lane's Electron entry: the launch argument and the marker that finds the app's processes by command line. */
export function appMainScript(lane: string): string {
    return join(lane, 'electron', 'out', 'main.js');
}

function processExists(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!processExists(pid)) {
            return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return !processExists(pid);
}

export type QuitReport = { closedGracefully: boolean; exited: boolean; killed: boolean; error: string | null };

/** Closes the app, verifies the process is gone, and kills only that pid when it lingers. */
export async function quitApp(session: AppSession): Promise<QuitReport> {
    let error: string | null = null;
    // A dirty project makes a window close wait on a native "save changes?" dialog, which no
    // run answers. `app.exit` skips the close events; the scope is throwaway, so nothing is lost.
    // The connection drops as the process exits, so a rejection here is expected.
    await session.app.evaluate(({ app }) => app.exit(0)).catch(logIgnored('app.exit evaluate'));
    if (await waitForExit(session.pid, 10_000)) {
        return { closedGracefully: true, exited: true, killed: false, error: null };
    }
    try {
        await Promise.race([
            session.app.close(),
            new Promise<never>((_resolve, reject) => {
                setTimeout(() => reject(new Error('app.close() timed out')), QUIT_GRACE_MS);
            }),
        ]);
    } catch (closeError) {
        error = closeError instanceof Error ? closeError.message : String(closeError);
    }
    const closedGracefully = error === null;
    if (await waitForExit(session.pid, 5000)) {
        return { closedGracefully, exited: true, killed: false, error };
    }
    process.kill(session.pid, 'SIGKILL');
    return { closedGracefully, exited: await waitForExit(session.pid, 5000), killed: true, error };
}
