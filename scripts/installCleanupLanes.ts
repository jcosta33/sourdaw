#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readCleanupFile } from './cleanupLaneBookkeeping.ts';
import { cleanupDirectory } from './cleanupLanes.ts';
import { githubAuthorizationGitEnv, resolvePrimaryRoot } from './githubAppIdentity.ts';
import { BOOTSTRAP_PATH } from './trusted-github/command-closures.ts';
import { snapshotImportSpecifiers } from './trusted-github/import-scan.ts';
import { trustedLocalImportClosure } from './trustedLocalImportClosure.ts';

export const CLEANUP_LABEL = 'com.sourdaw.lane-cleanup';
const WORKER = 'scripts/cleanupLanes.ts';
const PACKAGE = '{"type":"module"}\n';
export const CLEANUP_LAUNCH_WAIT_MS = 10_000;
const CLEANUP_LAUNCH_POLL_MS = 500;
const LAUNCHD_INITIALIZATION_FAILURE = /^78\b/;
export type CleanupInstallationPort = {
    primaryRoot: string;
    platform: NodeJS.Platform;
    uid: number;
    home: string;
    node: string;
    git: string;
    gh: string;
    capture: (command: string, args: string[]) => string;
    run: (command: string, args: string[]) => void;
    wait: (milliseconds: number) => void;
};
export type CleanupRuntimeBinding = {
    version: 1;
    primaryRoot: string;
    commit: string;
    node: string;
    git: string;
    gh: string;
    sources: Array<{ path: string; hash: string }>;
};

function hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function sourcePath(path: string): void {
    if (!/^scripts\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.ts$/.test(path)) {
        throw new Error('cleanup runtime contains an unsafe source path');
    }
}

function atomicWrite(path: string, contents: string, mode = 0o600): void {
    const candidate = `${path}.${randomUUID()}.candidate`;
    writeFileSync(candidate, contents, { flag: 'wx', mode });
    renameSync(candidate, path);
}

/** All authority is embedded in launchd arguments, outside the mutable runtime directory. */
export function cleanupRuntimeProgram(binding: CleanupRuntimeBinding, runtime: string): string {
    for (const source of binding.sources) {
        sourcePath(source.path);
    }
    return `
const fs = require('node:fs');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const url = require('node:url');
const binding = ${JSON.stringify(binding)};
const runtime = ${JSON.stringify(runtime)};
const env = { ...process.env };
for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') || key.startsWith('NODE_') || key.startsWith('SOURDAW_TRUSTED_')) delete env[key];
}
env.GIT_CONFIG_NOSYSTEM = '1'; env.GIT_CONFIG_GLOBAL = '/dev/null'; env.GIT_TERMINAL_PROMPT = '0';
const git = (args) => cp.execFileSync(binding.git, ['-C', binding.primaryRoot, ...args], { env, encoding: 'utf8' });
const regular = (file) => { const st = fs.lstatSync(file); if (!st.isFile() || st.isSymbolicLink()) throw Error('cleanup runtime file is not regular'); };
if (fs.realpathSync(binding.primaryRoot) !== binding.primaryRoot || fs.realpathSync(runtime) !== runtime ||
    path.dirname(path.dirname(runtime)) !== path.join(binding.primaryRoot, '.agents', 'lane-cleanup')) throw Error('cleanup runtime root changed');
const registry = git(['worktree', 'list', '--porcelain', '-z']);
if (registry.split('\\0')[0] !== 'worktree ' + binding.primaryRoot) throw Error('cleanup primary registry changed');
const origin = git(['remote', 'get-url', 'origin']).trim();
if (!['https://github.com/jcosta33/sourdaw.git', 'git@github.com:jcosta33/sourdaw.git'].includes(origin)) throw Error('cleanup origin changed');
git(['merge-base', '--is-ancestor', binding.commit, 'origin/main']);
regular(path.join(runtime, 'manifest.json'));
if (fs.readFileSync(path.join(runtime, 'manifest.json'), 'utf8') !== JSON.stringify(binding) + '\\n') throw Error('cleanup manifest changed');
regular(path.join(runtime, 'package.json'));
if (fs.readFileSync(path.join(runtime, 'package.json'), 'utf8') !== ${JSON.stringify(PACKAGE)}) throw Error('cleanup package changed');
const allowed = new Set(binding.sources.map((source) => source.path));
const directories = new Set();
for (const source of binding.sources) {
    const parts = source.path.split('/');
    for (let index = 1; index < parts.length; index += 1) directories.add(parts.slice(0, index).join('/'));
}
const inspect = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        const relative = path.relative(runtime, file).split(path.sep).join('/');
        if (entry.isDirectory()) {
            if (!directories.has(relative)) throw Error('cleanup runtime contains unexpected source');
            inspect(file);
            continue;
        }
        if (!entry.isFile() || entry.isSymbolicLink() || !allowed.has(relative)) throw Error('cleanup runtime contains unexpected source');
    }
};
inspect(path.join(runtime, 'scripts'));
for (const source of binding.sources) {
    if (!/^scripts\\/[A-Za-z0-9_-]+(?:\\/[A-Za-z0-9_-]+)*\\.ts$/.test(source.path)) throw Error('cleanup runtime source path changed');
    const file = path.join(runtime, source.path); regular(file);
    const bytes = fs.readFileSync(file, 'utf8');
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== source.hash ||
        bytes !== git(['show', binding.commit + ':' + source.path])) throw Error('cleanup runtime source changed');
}
process.chdir(binding.primaryRoot);
process.env.SOURDAW_TRUSTED_GIT_PATH = binding.git;
process.env.SOURDAW_TRUSTED_GH_PATH = binding.gh;
import(url.pathToFileURL(path.join(runtime, ${JSON.stringify(WORKER)})).href)
    .then(async (worker) => {
        try { await worker.runCleanup(binding.primaryRoot); }
        catch (error) { console.error(worker.cleanupFailureReason(error)); process.exitCode = 1; }
    })
    .catch(() => { console.error('verified cleanup runtime could not be loaded'); process.exitCode = 1; });
`.trim();
}

function xml(value: string): string {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function cleanupPlist(binding: CleanupRuntimeBinding, runtime: string, home: string): string {
    const args = [binding.node, '--no-warnings', '-e', cleanupRuntimeProgram(binding, runtime)];
    const logs = join(home, 'Library/Logs/Sourdaw/lane-cleanup');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${CLEANUP_LABEL}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(home)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml([dirname(binding.git), dirname(binding.gh), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'))}</string><key>NODE_OPTIONS</key><string></string><key>NODE_PATH</key><string></string></dict>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>
<key>StandardOutPath</key><string>${xml(join(logs, 'worker.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(logs, 'worker-error.log'))}</string>
</dict></plist>\n`;
}

function canonicalLauncherPath(primaryRoot: string, directory: string): string {
    if (directory !== join(primaryRoot, '.agents/lane-cleanup')) {
        throw new Error('protected primary launcher requires its canonical installation directory');
    }
    for (const parent of [primaryRoot, join(primaryRoot, dirname(BOOTSTRAP_PATH)), directory]) {
        const stat = lstatSync(parent);
        if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) {
            throw new Error('protected primary launcher requires canonical parent directories');
        }
    }
    const path = join(primaryRoot, BOOTSTRAP_PATH);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(path) !== path) {
        throw new Error('protected primary launcher must be a canonical regular file');
    }
    return path;
}

/** Refresh only the clean canonical launcher, or the exact blob this installer previously owned. */
export function refreshCleanupLauncher(port: CleanupInstallationPort, commit: string, directory: string): void {
    const path = canonicalLauncherPath(port.primaryRoot, directory);
    const next = port.capture(port.git, ['show', `${commit}:${BOOTSTRAP_PATH}`]);
    const current = readFileSync(path, 'utf8');
    const receiptPath = join(directory, 'launcher-installation.json');
    type InstalledBlob = { commit: string; hash: string };
    let receipt: (InstalledBlob & { previous?: InstalledBlob }) | undefined;
    const installedFile = readCleanupFile(receiptPath);
    if (installedFile !== undefined) {
        receipt = JSON.parse(installedFile.bytes.toString('utf8')) as InstalledBlob & { previous?: InstalledBlob };
    }
    const head = port.capture(port.git, ['show', `HEAD:${BOOTSTRAP_PATH}`]);
    const index = port.capture(port.git, ['show', `:${BOOTSTRAP_PATH}`]);
    const installed = [receipt, receipt?.previous].find((previous) => {
        if (previous === undefined || !/^[a-f0-9]{40}$/.test(previous.commit) || hash(current) !== previous.hash) {
            return false;
        }
        port.capture(port.git, ['merge-base', '--is-ancestor', previous.commit, commit]);
        return port.capture(port.git, ['show', `${previous.commit}:${BOOTSTRAP_PATH}`]) === current;
    });
    const previouslyInstalled = installed !== undefined;
    if ((current !== head && !previouslyInstalled) || index !== head) {
        throw new Error('protected primary launcher has local changes; refusing to overwrite it');
    }
    canonicalLauncherPath(port.primaryRoot, directory);
    if (readFileSync(path, 'utf8') !== current) {
        throw new Error('protected primary launcher changed during installation');
    }
    if (current !== next) {
        // Record both the approved replacement and its origin before publication, so interruption is recoverable.
        const installation: InstalledBlob & { previous?: InstalledBlob } = { commit, hash: hash(next) };
        if (installed !== undefined) {
            installation.previous = { commit: installed.commit, hash: installed.hash };
        }
        atomicWrite(receiptPath, `${JSON.stringify(installation)}\n`);
        atomicWrite(path, next, statSync(path).mode & 0o777);
    } else {
        atomicWrite(receiptPath, `${JSON.stringify({ commit, hash: hash(next) })}\n`);
    }
}

function assertExclusiveCleanupLog(path: string): void {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat !== undefined && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) {
        throw new Error('cleanup log path is not an exclusive regular file');
    }
}

function canonicalManagedDirectory(home: string, components: string[]): string {
    // The selected home is an existing authority anchor, never an alias to adopt or create.
    const assertCanonical = (path: string) => {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
            throw new Error('cleanup launchd installation requires canonical home and managed directories');
        }
    };
    assertCanonical(home);
    let path = home;
    for (const component of components) {
        path = join(path, component);
        if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
            mkdirSync(path, { mode: 0o700 });
        }
        assertCanonical(path);
    }
    return path;
}

type LaunchObservation = { runs: number; lastExitCode: string; executing: boolean };

/** Top-level `launchctl print` fields sit one tab deep; nested sections repeat names such as `state` deeper. */
function topLevelField(printed: string, name: string): string | undefined {
    return new RegExp(`^\\t${name} = (.*?)\\s*$`, 'm').exec(printed)?.[1];
}

function parseLaunchObservation(printed: string): LaunchObservation {
    return {
        runs: Number(topLevelField(printed, 'runs') ?? 0),
        lastExitCode: topLevelField(printed, 'last exit code') ?? '',
        executing: topLevelField(printed, 'state') === 'running' && /^\d+$/.test(topLevelField(printed, 'pid') ?? ''),
    };
}

function hasExited(observation: LaunchObservation): boolean {
    return observation.lastExitCode !== '' && observation.lastExitCode !== '(never exited)';
}

/** launchd counts a run at spawn, before initialization can fail, so a run alone settles nothing. */
function isSettled(observation: LaunchObservation): boolean {
    return observation.executing || (observation.runs > 0 && hasExited(observation));
}

function observeFirstLaunch(port: CleanupInstallationPort, service: string): LaunchObservation {
    let waited = 0;
    for (;;) {
        const observation = parseLaunchObservation(port.capture('/bin/launchctl', ['print', service]));
        if (isSettled(observation) || waited >= CLEANUP_LAUNCH_WAIT_MS) {
            return observation;
        }
        port.wait(CLEANUP_LAUNCH_POLL_MS);
        waited += CLEANUP_LAUNCH_POLL_MS;
    }
}

function launchFailure(
    observation: LaunchObservation,
    node: string,
    primaryRoot: string,
    home: string
): string | undefined {
    const workerError = join(home, 'Library/Logs/Sourdaw/lane-cleanup/worker-error.log');
    const remediation =
        `Inspect launchctl print and the macOS system log for the launchd error; worker output, if any, is at ${workerError}. ` +
        `Only if the macOS privacy log identifies a denial for ${node} accessing ${primaryRoot}, grant it ` +
        'Removable Volumes access for an external volume (or Full Disk Access if that denial requires it), ' +
        'then rerun pnpm lane:cleanup:install.';
    if (!isSettled(observation)) {
        return `launchd did not start or finish initializing the cleanup job for ${primaryRoot} within ${CLEANUP_LAUNCH_WAIT_MS / 1000} seconds. ${remediation}`;
    }
    if (!observation.executing && LAUNCHD_INITIALIZATION_FAILURE.test(observation.lastExitCode)) {
        return `launchd could not initialize the cleanup job for ${primaryRoot} (last exit code ${observation.lastExitCode}). ${remediation}`;
    }
    return undefined;
}

function assertCanonicalRuntimes(runtimes: string): void {
    const stat = lstatSync(runtimes);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(runtimes) !== runtimes) {
        throw new Error('cleanup runtime directory is not inside the primary checkout');
    }
}

/** Symlinked entries are skipped, never followed, so pruning cannot reach outside the runtimes directory. */
function pruneSupersededRuntimes(runtimes: string, current: string): void {
    assertCanonicalRuntimes(runtimes);
    for (const entry of readdirSync(runtimes, { withFileTypes: true })) {
        const path = join(runtimes, entry.name);
        if (path === current || !entry.isDirectory() || entry.isSymbolicLink()) {
            continue;
        }
        rmSync(path, { recursive: true });
    }
}

/** Puts back the job the failed install replaced, or leaves none when there was none before. */
function restorePreviousJob(port: CleanupInstallationPort, plist: string, previous: string | undefined): void {
    if (previous === undefined) {
        rmSync(plist);
        return;
    }
    atomicWrite(plist, previous);
    port.run('/bin/launchctl', ['bootstrap', `gui/${port.uid}`, plist]);
}

function bootoutIfLoaded(port: CleanupInstallationPort, service: string): void {
    try {
        port.run('/bin/launchctl', ['bootout', service]);
    } catch (error) {
        if (
            !(error instanceof Error) ||
            !/Could not find service|service not found|No such process/i.test(error.message)
        ) {
            throw error;
        }
    }
}

/** Replaces any loaded job with the new plist and returns the launch failure, if any. */
function activateCleanupJob(
    port: CleanupInstallationPort,
    service: string,
    plist: string,
    node: string,
    root: string,
    home: string
): string | undefined {
    let loaded = false;
    try {
        port.capture('/bin/launchctl', ['print', service]);
        loaded = true;
    } catch (error) {
        if (!(error instanceof Error) || !/Could not find service|service not found/i.test(error.message)) {
            throw error;
        }
    }
    if (loaded) {
        port.run('/bin/launchctl', ['bootout', service]);
    }
    port.run('/bin/launchctl', ['bootstrap', `gui/${port.uid}`, plist]);
    return launchFailure(observeFirstLaunch(port, service), node, root, home);
}

type CleanupRollback = { service: string; plist: string; previousPlist: string | undefined; runtime: string };

function rollBackCleanupJob(port: CleanupInstallationPort, rollback: CleanupRollback, failure: Error): never {
    let restoreFailure: string | undefined;
    try {
        bootoutIfLoaded(port, rollback.service);
        restorePreviousJob(port, rollback.plist, rollback.previousPlist);
    } catch (error) {
        restoreFailure = error instanceof Error ? error.message : String(error);
    }
    if (restoreFailure !== undefined) {
        // The installed plist may still name the new runtime, so it stays until a reinstall prunes it.
        throw new Error(`${failure.message} The previous cleanup job could not be restored: ${restoreFailure}`);
    }
    rmSync(rollback.runtime, { recursive: true });
    throw failure;
}

export function installCleanupLanes(port: CleanupInstallationPort): { plist: string; runtime: string } {
    if (port.platform !== 'darwin') {
        throw new Error('lane cleanup installation requires macOS launchd');
    }
    if (
        !Number.isSafeInteger(port.uid) ||
        port.uid < 0 ||
        [port.node, port.git, port.gh, port.primaryRoot, port.home].some((path) => !isAbsolute(path))
    ) {
        throw new Error('cleanup installation requires absolute executable and repository paths');
    }
    const root = realpathSync(port.primaryRoot);
    if (
        port.capture(port.git, ['worktree', 'list', '--porcelain', '-z']).split('\0')[0] !== `worktree ${root}` ||
        !['https://github.com/jcosta33/sourdaw.git', 'git@github.com:jcosta33/sourdaw.git'].includes(
            port.capture(port.git, ['remote', 'get-url', 'origin']).trim()
        )
    ) {
        throw new Error('cleanup installation requires the protected primary repository');
    }
    const commit = port.capture(port.git, ['rev-parse', 'origin/main^{commit}']).trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) {
        throw new Error('cleanup installation requires an approved origin/main commit');
    }
    const source = (path: string) => port.capture(port.git, ['show', `${commit}:${path}`]);
    const paths = [...trustedLocalImportClosure(WORKER, source)].sort();
    const verifiedPaths = new Set(paths);
    const sources = paths.map((path) => {
        sourcePath(path);
        const contents = source(path);
        if (
            snapshotImportSpecifiers(contents).some((specifier) => {
                if (specifier.startsWith('node:')) {
                    return false;
                }
                if (!specifier.startsWith('.')) {
                    return true;
                }
                return !verifiedPaths.has(posix.normalize(posix.join(posix.dirname(path), specifier)));
            })
        ) {
            throw new Error('cleanup runtime may use only verified relative sources and Node builtins');
        }
        return { path, hash: hash(contents) };
    });
    const agents = canonicalManagedDirectory(port.home, ['Library', 'LaunchAgents']);
    const logs = canonicalManagedDirectory(port.home, ['Library', 'Logs', 'Sourdaw', 'lane-cleanup']);
    for (const name of ['worker.log', 'worker-error.log']) {
        assertExclusiveCleanupLog(join(logs, name));
    }
    const directory = cleanupDirectory(root);
    const runtimes = join(directory, 'runtimes');
    mkdirSync(runtimes, { recursive: true, mode: 0o700 });
    assertCanonicalRuntimes(runtimes);
    const runtime = join(runtimes, `${commit}-${randomUUID()}`);
    mkdirSync(join(runtime, 'scripts'), { recursive: true, mode: 0o700 });
    for (const path of paths) {
        mkdirSync(dirname(join(runtime, path)), { recursive: true, mode: 0o700 });
        writeFileSync(join(runtime, path), source(path), { flag: 'wx', mode: 0o600 });
    }
    const binding: CleanupRuntimeBinding = {
        version: 1,
        primaryRoot: root,
        commit,
        node: realpathSync(port.node),
        git: realpathSync(port.git),
        gh: realpathSync(port.gh),
        sources,
    };
    writeFileSync(join(runtime, 'package.json'), PACKAGE, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(runtime, 'manifest.json'), `${JSON.stringify(binding)}\n`, { flag: 'wx', mode: 0o600 });
    refreshCleanupLauncher(port, commit, directory);
    const plist = join(agents, `${CLEANUP_LABEL}.plist`);
    const previousPlist = readCleanupFile(plist)?.bytes.toString('utf8');
    atomicWrite(plist, cleanupPlist(binding, runtime, port.home));
    const service = `gui/${port.uid}/${CLEANUP_LABEL}`;
    const rollback: CleanupRollback = { service, plist, previousPlist, runtime };
    let failure: string | undefined;
    try {
        failure = activateCleanupJob(port, service, plist, binding.node, root, port.home);
    } catch (error) {
        rollBackCleanupJob(port, rollback, error instanceof Error ? error : new Error(String(error)));
    }
    if (failure !== undefined) {
        rollBackCleanupJob(port, rollback, new Error(failure));
    }
    pruneSupersededRuntimes(runtimes, runtime);
    return { plist, runtime };
}

function main(): void {
    if (process.argv.length !== 2) {
        throw new Error('usage: pnpm lane:cleanup:install');
    }
    const root = resolvePrimaryRoot();
    const git = realpathSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim());
    const gh = realpathSync(execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim());
    const capture = (command: string, args: string[]) =>
        execFileSync(command, args, {
            cwd: root,
            env: githubAuthorizationGitEnv(),
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
        });
    const commit = capture(git, ['rev-parse', 'origin/main^{commit}']).trim();
    // Installation code and its parser must themselves be the approved sources, even from a lane.
    const entry = fileURLToPath(import.meta.url);
    const sourceRoot = dirname(dirname(entry));
    for (const path of trustedLocalImportClosure('scripts/installCleanupLanes.ts', (path) =>
        capture(git, ['show', `${commit}:${path}`])
    )) {
        if (readFileSync(join(sourceRoot, path), 'utf8') !== capture(git, ['show', `${commit}:${path}`])) {
            throw new Error('cleanup installer does not match approved origin/main sources');
        }
    }
    const result = installCleanupLanes({
        primaryRoot: root,
        platform: process.platform,
        uid: process.getuid?.() ?? -1,
        home: homedir(),
        node: process.execPath,
        git,
        gh,
        capture,
        run: (command, args) => {
            capture(command, args);
        },
        wait: (milliseconds) => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
        },
    });
    console.log(`Installed ${result.plist}; verified runtime ${pathToFileURL(result.runtime).pathname}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    try {
        main();
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
