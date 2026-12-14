import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import { win32 } from 'node:path';

const GUID = 'cb2ec773-9238-5261-b518-4ba3b6543c76';
const TIMEOUT = 300_000;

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
type Observation = { programs: string; entries: Entry[]; unsafe?: boolean };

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

function observe(): Observation {
    const encoded = Buffer.from(OBSERVE, 'utf16le').toString('base64');
    return JSON.parse(
        execFileSync(
            'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
            { encoding: 'utf8', timeout: 30_000 }
        )
    );
}

export function validateRegistration(observation: Observation, root: string, installed: boolean): void {
    assert.equal(observation.entries.length, 8, 'expected every registry hive and view');
    for (const hive of ['CurrentUser', 'LocalMachine']) {
        for (const view of ['Registry64', 'Registry32']) {
            for (const kind of ['install', 'uninstall']) {
                const matches = observation.entries.filter(
                    (entry) => entry.hive === hive && entry.view === view && entry.kind === kind
                );
                assert.equal(matches.length, 1, 'registry observation must be unambiguous');
                const entry = matches[0];
                assert(entry !== undefined);
                if (!installed || hive === 'LocalMachine') {
                    assert.equal(entry.exists, false, 'unexpected existing NSIS registration');
                } else if (entry.exists) {
                    if (kind === 'install') assert.equal(entry.location, root, 'unexpected install location');
                    else {
                        assert.equal(
                            entry.quiet,
                            `"${win32.join(root, 'Uninstall Sourdaw.exe')}" /currentuser /S`,
                            'unexpected quiet uninstall command'
                        );
                    }
                }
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
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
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

function run(binary: string, args: string[]): void {
    const result = spawnSync(binary, args, { stdio: 'inherit', timeout: TIMEOUT, shell: false });
    if (result.error !== undefined) throw result.error;
    assert.equal(result.status, 0, `process failed: ${binary}`);
}

export async function defaultNsisLifecycle(
    candidate: string,
    inspect: (binary: string, root: string) => Promise<void>
): Promise<void> {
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
    // Programs can be absent on a fresh machine; validate every existing ancestor.
    let ancestor = before.programs;
    while (!(await exists(ancestor))) {
        const parent = win32.dirname(ancestor);
        assert.notEqual(parent, ancestor, 'no existing known-folder ancestor');
        ancestor = parent;
    }
    await noReparse(ancestor);
    assert.equal(await exists(root), false, 'default install root already exists');
    validateRegistration(before, root, false);
    run(candidate, ['/S']);
    await regular(win32.join(root, 'Sourdaw.exe'));
    await regular(win32.join(root, 'Uninstall Sourdaw.exe'));
    let current = observe();
    assert.equal(current.programs, before.programs, 'known folder changed');
    assert.equal(current.unsafe, false, 'reparse point in install path');
    validateRegistration(current, root, true);
    await inspect(win32.join(root, 'Sourdaw.exe'), root);
    await regular(win32.join(root, 'Uninstall Sourdaw.exe'));
    current = observe();
    assert.equal(current.programs, before.programs, 'known folder changed');
    assert.equal(current.unsafe, false, 'reparse point in install path');
    validateRegistration(current, root, true);
    run(win32.join(root, 'Uninstall Sourdaw.exe'), ['/currentuser', '/S']);
    const deadline = Date.now() + 30_000;
    while (true) {
        const after = observe();
        assert.equal(after.programs, before.programs, 'known folder changed');
        assert.equal(after.unsafe, false, 'reparse point in install path');
        if (!(await exists(root)) && after.entries.every((entry) => !entry.exists)) {
            validateRegistration(after, root, false);
            return;
        }
        assert(Date.now() < deadline, 'uninstall did not remove the program and registrations');
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
}
