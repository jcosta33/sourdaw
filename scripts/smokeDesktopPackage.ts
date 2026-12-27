#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
    access,
    chmod,
    copyFile,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    realpath,
    rm,
    rmdir,
    stat,
    writeFile,
} from 'node:fs/promises';
import { homedir, release, tmpdir, version } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { type Page } from 'playwright';

import { type Diagnostics, emptyDiagnostics, printDiagnostics } from './desktopLatencyDiagnostics.ts';
import { waitForVisibleLaunchScreen } from './desktopLatencyLaunch.ts';
import { ELECTRON_RUNTIME_CONTRACT, MACOS_MINIMUM_SYSTEM_VERSION } from './electronRuntimeContract.ts';
import { harnessPluginDestination } from './installHarnessPlugin.ts';
import {
    automaticLaunchOptions,
    readBrowserProcess,
    readMountedAppImage,
    STARTUP_TIMEOUT_MS,
    verifyAutomaticStartup,
    verifyFallbackLaunch,
    verifySessionSurvivedRestart,
} from './linuxAppImageSmoke.ts';
import { startNestedWaylandCompositor } from './nestedWaylandCompositor.ts';
import {
    launchPackagedApp,
    step,
    type DesktopWindow,
    type PackagedApp,
    type PackagedAppOutput,
    type PackagedLaunchOptions,
} from './packagedAppSession.ts';
import {
    PLUGIN_DESCRIPTOR,
    runThenCleanUp,
    verifyNativePluginEditor,
    verifyNativePluginScan,
} from './packagedHarnessPlugin.ts';
import {
    captureLegalPayload,
    publishSelectedLegalPayload,
    readPackagedRuntimeProvenance,
    sha256,
    verifyPackageDigest,
    verifySourceLegal,
    verifyInstalledRoot,
    type LegalPayloadFile,
} from './packagedLegalPayload.ts';
import { bindRuntimeObservation } from './packagedRuntimeObservation.ts';

export { readPackagedRuntimeProvenance } from './packagedLegalPayload.ts';

export const FORMATS = {
    dmg: { extension: '.dmg', platform: 'darwin', arch: 'arm64', method: 'mount read-only and launch Sourdaw.app' },
    zip: { extension: '.zip', platform: 'darwin', arch: 'arm64', method: 'extract with ditto and launch Sourdaw.app' },
    nsis: {
        extension: '.exe',
        platform: 'win32',
        arch: 'x64',
        method: 'NSIS silent per-user install and launch Sourdaw.exe',
    },
    appimage: {
        extension: '.AppImage',
        platform: 'linux',
        arch: 'x64',
        method: 'AppImage --appimage-extract, then AppRun under Xvfb in CI',
    },
} as const;
export type Format = keyof typeof FORMATS;
type PackageArtifact = { name: string; sha256: string };
type ReceiptStatus = 'passed' | 'failed';
type PackagedRuntimeProvenance = {
    electronRevision: string;
    ffmpegRevision: string;
    files: { path: string; sha256: string }[];
};

type AppImageRunner = { os: string; kernel: string };
type DirectAppImageMountEvidence = { filesystem: string; runtimeProvenance: PackagedRuntimeProvenance };
type DirectAppImageEvidence = DirectAppImageMountEvidence & {
    spawnToFirstPageMs: { automatic: number; fallback: number };
    output?: PackagedAppOutput;
};
/** What the direct AppImage launch adds to the checks every installed package gets. */
type DirectLaunch = {
    launchOptions: PackagedLaunchOptions;
    checkStartup: (app: PackagedApp) => Promise<void>;
    observeMount: (app: PackagedApp) => Promise<DirectAppImageMountEvidence>;
};

const INSTALL_TIMEOUT_MS = 300_000;
const RENDERER_URL_PREFIX = 'app://sourdaw/';
const SAMPLE = 'levain/bassoon/PSBassoon_A1_v1_1.wav';
const SAMPLE_URL = `${RENDERER_URL_PREFIX}samples/${SAMPLE}`;
export function parseFormat(value: string | undefined): Format {
    switch (value) {
        case 'dmg':
        case 'zip':
        case 'nsis':
        case 'appimage':
            return value;
        case undefined:
        default:
            throw new Error('Expected a package format: dmg, zip, nsis, or appimage');
    }
}

async function verifyMacApp(directory: string, verify: (binary: string, root: string) => Promise<void>): Promise<void> {
    const root = join(directory, 'Sourdaw.app');
    const contents = join(root, 'Contents');
    const minimumSystemVersion = execFileSync(
        '/usr/bin/plutil',
        [
            '-extract',
            'LSMinimumSystemVersion',
            'raw',
            '-expect',
            'string',
            '-n',
            '-o',
            '-',
            join(contents, 'Info.plist'),
        ],
        { encoding: 'utf8', timeout: INSTALL_TIMEOUT_MS }
    );
    assert.equal(minimumSystemVersion, MACOS_MINIMUM_SYSTEM_VERSION, 'unexpected packaged LSMinimumSystemVersion');
    await verify(join(contents, 'MacOS', 'Sourdaw'), root);
}

function installedPackageDirectory(scratch: string): string {
    return join(scratch, 'installed');
}

export async function withInstalledPackage(
    format: Format,
    artifact: string,
    scratch: string,
    verify: (binary: string, root: string) => Promise<void>
): Promise<void> {
    const installed = installedPackageDirectory(scratch);
    const options = { cwd: scratch, stdio: 'inherit' as const, timeout: INSTALL_TIMEOUT_MS };
    switch (format) {
        case 'dmg':
            await mkdir(installed);
            execFileSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', installed, artifact], options);
            await runThenCleanUp(
                () => verifyMacApp(installed, verify),
                () => {
                    execFileSync('hdiutil', ['detach', installed], options);
                }
            );
            break;
        case 'zip':
            execFileSync('ditto', ['-x', '-k', artifact, installed], options);
            await verifyMacApp(installed, verify);
            break;
        case 'nsis': {
            // NSIS reads /D from the raw command line. Quote the executable and leave /D unquoted.
            const installer = spawnSync(artifact, ['/S', `/D=${installed}`], {
                ...options,
                argv0: `"${artifact}"`,
                windowsVerbatimArguments: true,
            });
            if (installer.error !== undefined) {
                throw installer.error;
            }
            assert.equal(installer.status, 0, 'the NSIS silent install failed');
            await verify(join(installed, 'Sourdaw.exe'), installed);
            break;
        }
        case 'appimage':
            await chmod(artifact, 0o755);
            // The type-2 runtime extracts its own payload. Starting AppRun directly keeps Electron
            // as the process the shared session owns and can quit; FUSE is not required on the runner.
            execFileSync(artifact, ['--appimage-extract'], { ...options, stdio: ['ignore', 'ignore', 'inherit'] });
            await verify(join(scratch, 'squashfs-root', 'AppRun'), join(scratch, 'squashfs-root'));
            break;
    }
}

export async function withPackageScratch(format: Format, scratch: string, work: () => Promise<void>): Promise<void> {
    const removeScratch = () => rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
    if (format !== 'dmg') {
        try {
            await work();
        } finally {
            await removeScratch();
        }
        return;
    }

    await runThenCleanUp(work, async () => {
        const installed = installedPackageDirectory(scratch);
        try {
            await rmdir(installed);
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                throw new Error(`Cannot remove DMG mountpoint ${installed}; preserving package scratch ${scratch}`, {
                    cause: error,
                });
            }
        }
        await removeScratch();
    });
}

export async function withFreshHarnessPlugin<Result>(verify: (pluginPath: string) => Promise<Result>): Promise<Result> {
    const source = await realpath(harnessPluginDestination(process.platform, homedir(), process.env.LOCALAPPDATA));
    // A fresh path under the authorized root forces a real scan even if another format populated the registry.
    const root = await mkdtemp(join(dirname(source), 'package-smoke-'));
    try {
        const path = join(root, basename(source));
        await copyFile(source, path);
        return await verify(path);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

async function verifyBundledSample(page: Page): Promise<void> {
    const { sampleUrl, signature } = await step('read a packaged WAV via app://', () =>
        page.evaluate(async (sample) => {
            const bridge = (window as DesktopWindow).sourdaw;
            if (bridge === undefined) {
                throw new Error('Sourdaw desktop bridge is not available');
            }
            const sampleUrl = `${await bridge.paths.samplesBase()}/${sample}`;
            const response = await fetch(sampleUrl);
            if (!response.ok) {
                throw new Error(`sample fetch returned HTTP ${response.status}: ${sampleUrl}`);
            }
            const bytes = new Uint8Array(await response.arrayBuffer());
            return { sampleUrl, signature: String.fromCharCode(...bytes.slice(0, 4), ...bytes.slice(8, 12)) };
        }, SAMPLE)
    );
    assert.equal(sampleUrl, SAMPLE_URL);
    assert.equal(signature, 'RIFFWAVE');
}

async function checkDirectAppImagePrerequisites(): Promise<void> {
    for (const key of ['APPIMAGE_EXTRACT_AND_RUN', 'APPIMAGE_NO_FUSE', 'TARGET_APPIMAGE', 'APPDIR', 'APPIMAGE']) {
        assert(process.env[key] === undefined, `direct AppImage smoke must run without inherited ${key}`);
    }
    const uid = process.getuid?.();
    assert(uid !== undefined && uid > 0, 'direct AppImage smoke requires a non-root Linux user');
    console.log(`Checking /dev/fuse access for unprivileged uid ${uid}`);
    const device = await stat('/dev/fuse');
    assert(device.isCharacterDevice(), '/dev/fuse must be a character device');
    await access('/dev/fuse', constants.R_OK | constants.W_OK);
}

async function appImageRunner(): Promise<AppImageRunner> {
    const osRelease = await readFile('/etc/os-release', 'utf8');
    const os = /^PRETTY_NAME="?([^"\r\n]+)"?$/mu.exec(osRelease)?.[1] ?? version();
    return { os, kernel: release() };
}

async function verifyInstalledApp(
    binary: string,
    scratch: string,
    pluginPath: string,
    diagnostics: Diagnostics,
    direct?: DirectLaunch
): Promise<{
    mount: DirectAppImageMountEvidence | undefined;
    output: PackagedAppOutput | undefined;
    launchCompleted: true;
    spawnToFirstPageMs: number;
}> {
    await access(binary, constants.X_OK);
    const app = await launchPackagedApp(binary, join(scratch, 'profile'), diagnostics, scratch, direct?.launchOptions);
    let mount: DirectAppImageMountEvidence | undefined;
    let output: PackagedAppOutput | undefined;
    try {
        await waitForVisibleLaunchScreen(app.page, STARTUP_TIMEOUT_MS);
        assert(app.page.url().startsWith(RENDERER_URL_PREFIX), 'expected the packaged app:// renderer');
        // Before the editor, which a launch still on Wayland would refuse for a less telling reason.
        await direct?.checkStartup(app);
        await verifyBundledSample(app.page);
        const pluginId = await verifyNativePluginScan(app.page, pluginPath);
        // Only the Linux runner has a display whose window handles this proves.
        if (process.platform === 'linux') {
            await verifyNativePluginEditor(app.page, pluginId, app.output);
        }
        mount = await direct?.observeMount(app);
    } finally {
        try {
            if (direct === undefined) {
                await app.quit();
            } else {
                await app.quitObserved();
            }
            output = await app.outputAfterClose();
            if (output === undefined) {
                console.warn('Packaged app output did not drain. Runtime version evidence is unavailable.');
            }
        } finally {
            process.stdout.write(`\n--- packaged app output ---\n${app.output().trim()}\n`);
        }
    }
    return { mount, output, launchCompleted: true, spawnToFirstPageMs: app.firstPageMs };
}

async function verifyDirectAppImage(
    copy: string,
    artifact: PackageArtifact,
    scratch: string,
    diagnostics: Diagnostics
): Promise<DirectAppImageEvidence> {
    await checkDirectAppImagePrerequisites();
    console.log(`Executing copied AppImage ${artifact.name} (${artifact.sha256})`);
    const compositor = await startNestedWaylandCompositor();
    try {
        const launchOptions = automaticLaunchOptions(compositor.env);
        const automatic = await withFreshHarnessPlugin((pluginPath) =>
            verifyInstalledApp(copy, scratch, pluginPath, diagnostics, {
                launchOptions,
                checkStartup: (app) =>
                    step('verify the app restarted itself on X11', () => verifyAutomaticStartup(app, launchOptions)),
                observeMount: (app) =>
                    step('verify the restarted session, the live AppImage FUSE mount and runtime files', async () => {
                        const { pid } = await readBrowserProcess(app.page);
                        verifySessionSurvivedRestart(launchOptions, pid, app.output());
                        const { filesystem, executable } = await readMountedAppImage(pid, app.output(), copy);
                        const runtimeProvenance = await readPackagedRuntimeProvenance(executable, FORMATS.appimage);
                        return { filesystem, runtimeProvenance };
                    }),
            })
        );
        assert(automatic.mount !== undefined, 'direct launch must observe the running AppImage mount');
        const fallback = await withFreshHarnessPlugin((pluginPath) =>
            verifyFallbackLaunch(copy, scratch, pluginPath, diagnostics, compositor.env)
        );
        return {
            ...automatic.mount,
            output: automatic.output,
            spawnToFirstPageMs: { automatic: automatic.spawnToFirstPageMs, fallback },
        };
    } catch (error) {
        process.stdout.write(`\n--- Weston output ---\n${compositor.output().trim()}\n`);
        throw error;
    } finally {
        await compositor.stop();
    }
}

function observedLaunchEvidence(runtimeProvenance: PackagedRuntimeProvenance) {
    // Only locally defined outcomes reach the receipt. Raw diagnostics stay in the CI log.
    return {
        runtimeProvenance,
        renderer: 'launch-screen',
        rendererUrlPrefix: RENDERER_URL_PREFIX,
        sample: SAMPLE_URL,
        nativeIpc: 'is_scan_path_authorized returned true',
        plugin: { descriptorId: PLUGIN_DESCRIPTOR, format: 'clap', matchesInstalledFixture: true },
    };
}

export function packageReceipt(
    head: string,
    format: Format,
    status: ReceiptStatus,
    artifact: PackageArtifact | undefined,
    runtimeProvenance: PackagedRuntimeProvenance | undefined,
    output?: PackagedAppOutput
) {
    const receipt = {
        head,
        platform: process.platform,
        arch: process.arch,
        format,
        launchMethod: FORMATS[format].method,
        status,
        artifact,
    };
    if (status === 'failed') {
        return receipt;
    }

    assert(runtimeProvenance !== undefined, 'successful smoke must observe the installed runtime files');
    const launchEvidence = {
        ...observedLaunchEvidence(runtimeProvenance),
        ...bindRuntimeObservation(output, artifact?.sha256, receipt),
    };
    if (FORMATS[format].platform === 'darwin') {
        return { ...receipt, minimumSystemVersion: MACOS_MINIMUM_SYSTEM_VERSION, ...launchEvidence };
    }
    return { ...receipt, ...launchEvidence };
}

export function directAppImageReceipt(
    head: string,
    artifact: PackageArtifact | undefined,
    runner: AppImageRunner,
    evidence: DirectAppImageEvidence | undefined
) {
    const receipt = {
        head,
        platform: 'linux',
        arch: 'x64',
        format: 'appimage',
        launchMethod: 'execute AppImage via FUSE under Xvfb in CI',
        requestedMode: 'direct-fuse',
        artifact,
        runner,
    } as const;
    if (evidence === undefined) {
        return { ...receipt, status: 'failed' } as const;
    }
    assert(artifact !== undefined, 'successful AppImage smoke must identify the copied package');
    return {
        ...receipt,
        status: 'passed',
        filesystem: evidence.filesystem,
        editorSession:
            'XDG_SESSION_TYPE=wayland with Weston nested in Xvfb, not a real Wayland desktop: no platform flag passed, the app restarted itself on X11 and the editor embedded',
        fallbackSession:
            'XDG_SESSION_TYPE=wayland with Weston nested in Xvfb, not a real Wayland desktop: DISPLAY named no X server, the app stayed on Wayland and refused the editor',
        spawnToFirstPageMs: evidence.spawnToFirstPageMs,
        ...observedLaunchEvidence(evidence.runtimeProvenance),
        ...bindRuntimeObservation(evidence.output, artifact.sha256, receipt),
    } as const;
}

export async function writeReceipt(
    directory: string,
    name: string,
    receipt: { status: ReceiptStatus; artifact: PackageArtifact | undefined }
): Promise<void> {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${name}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(`${name}: ${receipt.status} ${JSON.stringify(receipt.artifact)}`);
}

async function prepareLegalSource(exportLegal: boolean, expectedDigest: string | undefined) {
    let sourceSnapshot: { path: string; sha256: string }[] | undefined;
    if (exportLegal) {
        assert(expectedDigest !== undefined);
        assert.match(expectedDigest, /^[0-9a-f]{64}$/u, 'expected package SHA256 must be lowercase hex');
        assert(process.env.SOURDAW_PACKAGE_HEAD !== undefined, 'legal export requires SOURDAW_PACKAGE_HEAD');
        sourceSnapshot = await verifySourceLegal(process.env.SOURDAW_PACKAGE_HEAD);
        const contractBytes = await readFile(resolve('public/legal/ELECTRON-SOURCES.json'));
        assert.equal(
            createHash('sha256').update(contractBytes).digest('hex'),
            sourceSnapshot.find((file) => file.path === 'ELECTRON-SOURCES.json')?.sha256,
            'source runtime contract changed'
        );
        assert.deepEqual(
            JSON.parse(contractBytes.toString('utf8')),
            ELECTRON_RUNTIME_CONTRACT,
            'runtime contract differs from committed legal source'
        );
    }
    return sourceSnapshot;
}

export async function inspectInstalledPackage(
    binary: string,
    expectedRoot: string,
    scratch: string,
    target: (typeof FORMATS)[Format],
    sourceSnapshot: { path: string; sha256: string }[] | undefined,
    exportLegal: boolean,
    pluginPath: string,
    diagnostics: Diagnostics
) {
    const mac = target.platform === 'darwin';
    const actualRoot = mac ? resolve(dirname(binary), '..', '..') : dirname(binary);
    if (exportLegal) {
        await verifyInstalledRoot(scratch, expectedRoot, actualRoot);
    }
    const runtimeProvenance = await readPackagedRuntimeProvenance(
        binary,
        target,
        ELECTRON_RUNTIME_CONTRACT,
        undefined,
        sourceSnapshot
    );
    let legalPayload: LegalPayloadFile[] | undefined;
    if (exportLegal) {
        legalPayload = await captureLegalPayload(
            scratch,
            expectedRoot,
            actualRoot,
            mac ? 'Contents/Resources/legal' : 'resources/legal',
            runtimeProvenance.files
        );
    }
    const launch = await verifyInstalledApp(binary, scratch, pluginPath, diagnostics);
    return { runtimeProvenance, legalPayload, output: launch.output, launchCompleted: launch.launchCompleted };
}

function smokeArguments() {
    const format = parseFormat(process.argv[2]);
    const receipts = process.argv[3];
    assert(receipts !== undefined, 'Pass a directory for the package smoke receipts');
    const mode = process.argv[4];
    const directFuse = mode === '--direct-fuse';
    const exportLegal = mode === '--export-legal';
    assert(
        (mode === undefined && process.argv.length === 4) ||
            (directFuse && format === 'appimage' && process.argv.length === 5) ||
            (exportLegal && process.argv.length === 6),
        'Use --direct-fuse for AppImage or --export-legal <package-sha256>'
    );
    const expectedDigest = process.argv[5];
    return { format, receipts, directFuse, exportLegal, expectedDigest };
}

async function main(): Promise<void> {
    const { format, receipts, directFuse, exportLegal, expectedDigest } = smokeArguments();
    const sourceSnapshot = await prepareLegalSource(exportLegal, expectedDigest);
    const target = FORMATS[format];
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.match(head, /^[0-9a-f]{40}$/u);
    const diagnostics = emptyDiagnostics();
    let status: ReceiptStatus = 'failed';
    let artifact: PackageArtifact | undefined;
    let runtimeProvenance: PackagedRuntimeProvenance | undefined;
    let runner: AppImageRunner | undefined;
    let outputAfterLaunch: PackagedAppOutput | undefined;
    let directEvidence: DirectAppImageEvidence | undefined;
    let completed = false;
    let legalPayload: LegalPayloadFile[] | undefined;
    try {
        assert.equal(head, process.env.SOURDAW_PACKAGE_HEAD ?? head, 'checkout differs from the requested head');
        assert.equal(process.platform, target.platform);
        assert.equal(process.arch, target.arch);
        if (directFuse) {
            runner = await appImageRunner();
            console.log(`Direct AppImage FUSE smoke on ${runner.os} (${runner.kernel})`);
        }
        const output = resolve('release/desktop');
        const names = (await readdir(output)).filter((name) => name.endsWith(target.extension));
        assert.equal(
            names.length,
            1,
            `Expected exactly one ${target.extension} package in ${output}: ${names.join(', ')}`
        );
        const name = names[0];
        assert(name !== undefined);
        const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sourdaw-package-')));
        await withPackageScratch(format, scratch, async () => {
            const copy = join(scratch, name);
            await copyFile(join(output, name), copy);
            artifact = { name, sha256: await sha256(copy) };
            if (exportLegal) {
                assert(expectedDigest !== undefined);
                verifyPackageDigest(artifact.sha256, expectedDigest);
            }
            await withFreshHarnessPlugin((pluginPath) =>
                withInstalledPackage(format, copy, scratch, async (binary, expectedRoot) => {
                    const result = await inspectInstalledPackage(
                        binary,
                        expectedRoot,
                        scratch,
                        target,
                        sourceSnapshot,
                        exportLegal,
                        pluginPath,
                        diagnostics
                    );
                    runtimeProvenance = result.runtimeProvenance;
                    legalPayload = result.legalPayload;
                    outputAfterLaunch = result.output;
                })
            );
            if (directFuse) {
                await writeReceipt(
                    receipts,
                    format,
                    packageReceipt(head, format, 'passed', artifact, runtimeProvenance, outputAfterLaunch)
                );
                status = 'passed';
                directEvidence = await verifyDirectAppImage(copy, artifact, scratch, diagnostics);
            }
        });
        status = 'passed';
        completed = true;
    } finally {
        printDiagnostics(diagnostics);
        if (!directFuse || status === 'failed') {
            await writeReceipt(
                receipts,
                format,
                packageReceipt(head, format, status, artifact, runtimeProvenance, outputAfterLaunch)
            );
        }
        if (directFuse) {
            await writeReceipt(
                receipts,
                'appimage-direct',
                directAppImageReceipt(
                    head,
                    artifact,
                    runner ?? { os: version(), kernel: release() },
                    completed ? directEvidence : undefined
                )
            );
        }
    }
    if (exportLegal) {
        assert(legalPayload !== undefined, 'legal payload was not captured');
        assert(artifact !== undefined, 'package artifact was not captured');
        await publishSelectedLegalPayload(receipts, head, format, target, artifact, legalPayload);
    }
}

if (import.meta.main) {
    await main();
}
