import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';

import { emptyDiagnostics, printDiagnostics } from './desktopLatencyDiagnostics.ts';
import { sha256 } from './packagedLegalPayload.ts';
import { FORMATS, inspectInstalledPackage, withFreshHarnessPlugin, writeReceipt } from './smokeDesktopPackage.ts';

const GUID = 'cb2ec773-9238-5261-b518-4ba3b6543c76';

// This program reads fixed registry paths only; no registry value is evaluated as code.
export const OBSERVE = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$guid = '${GUID}'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SourdawKnownFolder {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
}
'@
$id = [Guid]'5CD7AEE2-2219-4A67-B85D-6C9CE15660CB'
$ptr = [IntPtr]::Zero
$result = [SourdawKnownFolder]::SHGetKnownFolderPath([ref]$id, 0x4000, [IntPtr]::Zero, [ref]$ptr)
if ($result -ne 0) { throw "SHGetKnownFolderPath failed: $result" }
try { $programs = [Runtime.InteropServices.Marshal]::PtrToStringUni($ptr) } finally { [Runtime.InteropServices.Marshal]::FreeCoTaskMem($ptr) }
$entries = @()
foreach ($hive in @('CurrentUser', 'LocalMachine')) {
  foreach ($view in @('Registry64', 'Registry32')) {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Enum]::Parse([Microsoft.Win32.RegistryHive], $hive), [Enum]::Parse([Microsoft.Win32.RegistryView], $view))
    try {
      foreach ($kind in @('install', 'uninstall')) {
        $path = if ($kind -eq 'install') { 'Software\' + $guid } else { 'Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $guid }
        $key = $base.OpenSubKey($path, $false)
        try {
          if ($null -eq $key) { $entries += @{ hive=$hive; view=$view; kind=$kind; exists=$false } }
          else { $entries += @{ hive=$hive; view=$view; kind=$kind; exists=$true; location=$key.GetValue('InstallLocation', $null, 'DoNotExpandEnvironmentNames'); display=$key.GetValue('DisplayName', $null, 'DoNotExpandEnvironmentNames'); quiet=$key.GetValue('QuietUninstallString', $null, 'DoNotExpandEnvironmentNames') } }
        } finally { if ($null -ne $key) { $key.Dispose() } }
      }
    } finally { $base.Dispose() }
  }
}
$unsafe = $false
foreach ($target in @($programs, (Join-Path $programs 'Sourdaw'), (Join-Path $programs 'Sourdaw\Sourdaw.exe'), (Join-Path $programs 'Sourdaw\Uninstall Sourdaw.exe'))) {
  $path = $target
  while ($path) {
    try {
      $attributes = [IO.File]::GetAttributes($path)
      if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $unsafe = $true }
    } catch [IO.FileNotFoundException] {} catch [IO.DirectoryNotFoundException] {}
    $parent = [IO.Path]::GetDirectoryName($path)
    if ($parent -eq $path) { break }
    $path = $parent
  }
}
@{ programs=$programs; entries=$entries; unsafe=$unsafe } | ConvertTo-Json -Depth 5 -Compress
`;

type Entry = {
    hive: string;
    view: string;
    kind: string;
    exists: boolean;
    location?: unknown;
    display?: unknown;
    quiet?: unknown;
};
type Observation = { programs: string; entries: Entry[]; unsafe: boolean };

export function admitDefaultLifecycle(platform: string, arch: string, env: NodeJS.ProcessEnv): void {
    assert.equal(platform, 'win32');
    assert.equal(arch, 'x64');
    assert.equal(env.GITHUB_ACTIONS, 'true');
    assert.equal(env.RUNNER_OS, 'Windows');
    assert.equal(env.RUNNER_ARCH, 'X64');
    assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted');
    assert.equal(env.GITHUB_JOB, 'packages');
    assert.equal(env.SOURDAW_NSIS_DEFAULT_LIFECYCLE, 'hosted-package-smoke');
    assert.match(
        env.GITHUB_WORKFLOW_REF ?? '',
        /^jcosta33\/sourdaw\/\.github\/workflows\/desktop-package-smoke\.yml@[^\r\n]+$/u
    );
    assert.match(env.SOURDAW_PACKAGE_HEAD ?? '', /^[0-9a-f]{40}$/u);
}

export function parseObservation(value: unknown): Observation {
    assert(value !== null && typeof value === 'object', 'invalid registry observation');
    assert('programs' in value && typeof value.programs === 'string', 'missing known folder');
    assert('unsafe' in value && typeof value.unsafe === 'boolean', 'missing reparse observation');
    assert('entries' in value && Array.isArray(value.entries), 'missing registry entries');
    const entries: unknown[] = value.entries;
    return {
        programs: value.programs,
        unsafe: value.unsafe,
        entries: entries.map((entry) => {
            assert(entry !== null && typeof entry === 'object', 'invalid registry entry');
            assert(
                'hive' in entry && (entry.hive === 'CurrentUser' || entry.hive === 'LocalMachine'),
                'invalid registry hive'
            );
            assert(
                'view' in entry && (entry.view === 'Registry64' || entry.view === 'Registry32'),
                'invalid registry view'
            );
            assert(
                'kind' in entry && (entry.kind === 'install' || entry.kind === 'uninstall'),
                'invalid registry kind'
            );
            assert('exists' in entry && typeof entry.exists === 'boolean', 'invalid registry presence');
            return {
                hive: entry.hive,
                view: entry.view,
                kind: entry.kind,
                exists: entry.exists,
                location: 'location' in entry ? entry.location : undefined,
                quiet: 'quiet' in entry ? entry.quiet : undefined,
            };
        }),
    };
}

function observe(): Observation {
    const encoded = Buffer.from(OBSERVE, 'utf16le').toString('base64');
    const parsed: unknown = JSON.parse(
        execFileSync(
            'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
            { encoding: 'utf8', timeout: 30_000 }
        )
    );
    return parseObservation(parsed);
}

function validateEntry(
    entries: Entry[],
    hive: string,
    view: string,
    kind: string,
    root: string,
    installed: boolean
): void {
    const matches = entries.filter((entry) => entry.hive === hive && entry.view === view && entry.kind === kind);
    assert.equal(matches.length, 1, 'registry observation must be unambiguous');
    const entry = matches[0];
    assert(entry !== undefined);
    if (!installed || hive === 'LocalMachine') {
        assert.equal(entry.exists, false, 'unexpected existing NSIS registration');
        return;
    }
    if (!entry.exists) {
        return;
    }
    if (kind === 'install') {
        assert.equal(entry.location, root, 'unexpected install location');
        return;
    }
    assert.equal(
        entry.quiet,
        `"${win32.join(root, 'Uninstall Sourdaw.exe')}" /currentuser /S`,
        'unexpected quiet uninstall command'
    );
}

export function validateRegistration(observation: Observation, root: string, installed: boolean): void {
    assert.equal(observation.entries.length, 8, 'expected every registry hive and view');
    for (const hive of ['CurrentUser', 'LocalMachine']) {
        for (const view of ['Registry64', 'Registry32']) {
            for (const kind of ['install', 'uninstall']) {
                validateEntry(observation.entries, hive, view, kind, root, installed);
            }
        }
    }
    if (installed) {
        assert(
            ['Registry64', 'Registry32'].some((view) =>
                ['install', 'uninstall'].every((kind) =>
                    observation.entries.some(
                        (entry) =>
                            entry.hive === 'CurrentUser' && entry.view === view && entry.kind === kind && entry.exists
                    )
                )
            ),
            'registrations must coexist in one user view'
        );
    }
}

async function exists(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

async function noReparse(path: string): Promise<void> {
    let current = win32.parse(path).root;
    for (const part of path.slice(current.length).split('\\').filter(Boolean)) {
        current = win32.join(current, part);
        const item = await lstat(current);
        assert(!item.isSymbolicLink(), `reparse point in ${current}`);
    }
}

async function regular(path: string): Promise<void> {
    await noReparse(path);
    assert((await lstat(path)).isFile(), `expected regular file: ${path}`);
    assert.equal((await stat(path)).nlink, 1, `hard-linked executable: ${path}`);
}

export type LifecycleEffects = {
    install: (candidate: string) => void;
    uninstall: (uninstaller: string) => void;
};
type LifecycleProbes = {
    observe: () => Observation;
    exists: (path: string) => Promise<boolean>;
    regular: (path: string) => Promise<void>;
    delay: () => Promise<void>;
    now: () => number;
};

export async function runOwnedLifecycle(
    candidate: string,
    root: string,
    before: Observation,
    inspect: (binary: string, root: string) => Promise<true>,
    effects: LifecycleEffects,
    probes: LifecycleProbes
): Promise<{ launchAndQuit: true; removal: true }> {
    const programs = before.programs;
    assert.equal(await probes.exists(root), false, 'default install root already exists');
    validateRegistration(before, root, false);
    effects.install(candidate);
    const executable = win32.join(root, 'Sourdaw.exe');
    const uninstaller = win32.join(root, 'Uninstall Sourdaw.exe');
    await probes.regular(executable);
    await probes.regular(uninstaller);
    let current = probes.observe();
    assert.equal(current.programs, programs, 'known folder changed');
    assert.equal(current.unsafe, false, 'reparse point in install path');
    validateRegistration(current, root, true);
    const launch = await inspect(executable, root);
    assert.equal(launch, true, 'packed launch and quit did not complete');
    await probes.regular(uninstaller);
    current = probes.observe();
    assert.equal(current.programs, programs, 'known folder changed');
    assert.equal(current.unsafe, false, 'reparse point in install path');
    validateRegistration(current, root, true);
    effects.uninstall(uninstaller);
    const deadline = probes.now() + 30_000;
    for (;;) {
        const after = probes.observe();
        assert.equal(after.programs, programs, 'known folder changed');
        assert.equal(after.unsafe, false, 'reparse point in install path');
        if (!(await probes.exists(root)) && after.entries.every((entry) => !entry.exists)) {
            validateRegistration(after, root, false);
            return { launchAndQuit: true, removal: true };
        }
        assert(probes.now() < deadline, 'uninstall did not remove the program and registrations');
        await probes.delay();
    }
}

export async function defaultNsisLifecycle(
    candidate: string,
    inspect: (binary: string, root: string) => Promise<true>,
    effects: LifecycleEffects
): Promise<{ launchAndQuit: true; removal: true }> {
    admitDefaultLifecycle(process.platform, process.arch, process.env);
    const before = observe();
    const local = process.env.LOCALAPPDATA;
    assert(
        local !== undefined && /^[A-Za-z]:\\/u.test(local) && win32.normalize(local) === local,
        'invalid local app data'
    );
    assert.equal(before.programs, win32.join(local, 'Programs'), 'unexpected known folder');
    assert.equal(before.unsafe, false, 'reparse point in install path');
    const root = win32.join(before.programs, 'Sourdaw');
    let ancestor = before.programs;
    while (!(await exists(ancestor))) {
        const parent = win32.dirname(ancestor);
        assert.notEqual(parent, ancestor, 'no existing known-folder ancestor');
        ancestor = parent;
    }
    await noReparse(ancestor);
    return runOwnedLifecycle(candidate, root, before, inspect, effects, {
        observe,
        exists,
        regular,
        delay: () => new Promise((resolve) => setTimeout(resolve, 500)),
        now: Date.now,
    });
}

function defaultLifecycleReceipt(
    status: 'failed' | 'passed',
    artifact: { name: string; sha256: string } | undefined,
    head: string
) {
    const receipt = { status, artifact, requestedHead: process.env.SOURDAW_PACKAGE_HEAD, observedHead: head };
    if (status === 'failed') {
        return receipt;
    }
    return { ...receipt, defaultInstall: true, launchAndQuit: true, registeredQuietUninstall: true, removal: true };
}

export async function runDefaultNsisSmoke(receipts: string, effects: LifecycleEffects): Promise<void> {
    admitDefaultLifecycle(process.platform, process.arch, process.env);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.match(head, /^[0-9a-f]{40}$/u);
    assert.equal(head, process.env.SOURDAW_PACKAGE_HEAD, 'checkout differs from the requested head');
    const diagnostics = emptyDiagnostics();
    let artifact: { name: string; sha256: string } | undefined;
    let status: 'failed' | 'passed' = 'failed';
    try {
        const output = resolve('release/desktop');
        const names = (await readdir(output)).filter((name) => name.endsWith(FORMATS.nsis.extension));
        assert.equal(names.length, 1, 'expected exactly one NSIS candidate');
        const name = names[0];
        assert(name !== undefined);
        const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sourdaw-package-')));
        try {
            const copy = join(scratch, name);
            await copyFile(join(output, name), copy);
            artifact = { name, sha256: await sha256(copy) };
            const evidence = await withFreshHarnessPlugin((pluginPath) =>
                defaultNsisLifecycle(
                    copy,
                    async (binary, root) => {
                        const inspection = await inspectInstalledPackage(
                            binary,
                            root,
                            scratch,
                            FORMATS.nsis,
                            undefined,
                            false,
                            pluginPath,
                            diagnostics
                        );
                        return inspection.launchCompleted;
                    },
                    effects
                )
            );
            assert.equal(evidence.launchAndQuit, true, 'default lifecycle did not complete the packed launch');
            assert.equal(evidence.removal, true, 'default lifecycle did not complete removal');
        } finally {
            await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
        }
        status = 'passed';
    } finally {
        printDiagnostics(diagnostics);
        const receipt = defaultLifecycleReceipt(status, artifact, head);
        await writeReceipt(receipts, 'nsis-default-lifecycle', receipt);
    }
}
