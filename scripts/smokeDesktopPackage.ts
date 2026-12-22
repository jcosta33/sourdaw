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
    readlink,
    realpath,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import { homedir, release, tmpdir, version } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, toNamespacedPath } from 'node:path';

import { type Page } from 'playwright';

import { type SourdawBridge } from '../electron/channels.ts';

import { type Diagnostics, emptyDiagnostics, printDiagnostics } from './desktopLatencyDiagnostics.ts';
import { waitForVisibleLaunchScreen } from './desktopLatencyLaunch.ts';
import { ELECTRON_RUNTIME_CONTRACT, MACOS_MINIMUM_SYSTEM_VERSION } from './electronRuntimeContract.ts';
import { harnessPluginDestination } from './installHarnessPlugin.ts';
import { launchPackagedApp, step, type PackagedAppOutput, type PackagedLaunchOptions } from './packagedAppSession.ts';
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
type DesktopWindow = Window & { readonly sourdaw?: SourdawBridge };
type PackageArtifact = { name: string; sha256: string };
type ReceiptStatus = 'passed' | 'failed';
type PackagedRuntimeProvenance = {
    electronRevision: string;
    ffmpegRevision: string;
    files: { path: string; sha256: string }[];
};

type AppImageRunner = { os: string; kernel: string };
type AppImageMount = {
    executable: string;
    appDir: string;
    appImage: string | undefined;
    filesystem: string;
};
type DirectAppImageMountEvidence = { filesystem: string; runtimeProvenance: PackagedRuntimeProvenance };
type DirectAppImageEvidence = DirectAppImageMountEvidence & { output?: PackagedAppOutput };

const STARTUP_TIMEOUT_MS = 45_000;
const SCAN_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 300_000;
const RENDERER_URL_PREFIX = 'app://sourdaw/';
const SAMPLE = 'levain/bassoon/PSBassoon_A1_v1_1.wav';
const SAMPLE_URL = `${RENDERER_URL_PREFIX}samples/${SAMPLE}`;
const PLUGIN_DESCRIPTOR = 'com.sourdaw.harness-tone';
/** The size `crates/sourdaw-harness-tone/src/gui.rs` states for its editor. */
const HARNESS_EDITOR_SIZE = { width: 640, height: 360 };
const HARNESS_INSTANCE_ID = 'package-smoke-editor';
const EMBEDDING_TIMEOUT_MS = 5_000;
/**
 * Plugin editors need X11, and a Wayland user is told to start the app with
 * this flag. Without it, a session type of `wayland` makes Chromium choose
 * Wayland, so an editor that opens proves the flag reached Chromium and won.
 */
export const X11_FLAG_UNDER_WAYLAND: PackagedLaunchOptions = {
    args: ['--ozone-platform=x11'],
    env: { XDG_SESSION_TYPE: 'wayland' },
};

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

async function withInstalledPackage(
    format: Format,
    artifact: string,
    scratch: string,
    verify: (binary: string, root: string) => Promise<void>
): Promise<void> {
    const installed = join(scratch, 'installed');
    const options = { cwd: scratch, stdio: 'inherit' as const, timeout: INSTALL_TIMEOUT_MS };
    switch (format) {
        case 'dmg':
            await mkdir(installed);
            execFileSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', installed, artifact], options);
            try {
                await verifyMacApp(installed, verify);
            } finally {
                execFileSync('hdiutil', ['detach', installed], options);
            }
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

function findHarnessPlugin(result: unknown): { id: string; path: string } {
    assert(
        result !== null && typeof result === 'object' && 'plugins' in result && Array.isArray(result.plugins),
        'scan_plugins returned no plugin list'
    );
    const plugins: unknown[] = result.plugins;
    const plugin = plugins.find(
        (entry): entry is Record<'descriptor_id', unknown> =>
            entry !== null &&
            typeof entry === 'object' &&
            'descriptor_id' in entry &&
            entry.descriptor_id === PLUGIN_DESCRIPTOR
    );
    assert(plugin !== undefined, `scan_plugins did not return ${PLUGIN_DESCRIPTOR}: ${JSON.stringify(result)}`);
    assert('format' in plugin && plugin.format === 'clap', 'scan_plugins did not identify the fixture as CLAP');
    assert(
        'path' in plugin && typeof plugin.path === 'string',
        'scan_plugins did not return a path for the harness plugin'
    );
    assert('id' in plugin && typeof plugin.id === 'string', 'scan_plugins did not return an id for the harness plugin');
    return { id: plugin.id, path: plugin.path };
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

async function verifyNativePluginScan(page: Page, pluginPath: string): Promise<string> {
    const scanRoot = dirname(pluginPath);
    const authorized = await step('authorize the fixture folder through native IPC', () =>
        page.evaluate((root) => {
            const bridge = (window as DesktopWindow).sourdaw;
            if (bridge === undefined) {
                throw new Error('Sourdaw desktop bridge is not available');
            }
            return bridge.invoke('is_scan_path_authorized', [root]);
        }, scanRoot)
    );
    assert.equal(authorized, true, `the native addon did not authorize ${scanRoot}`);
    const scan = await step(
        'scan the real CLAP fixture with the packaged helper',
        () =>
            page.evaluate((root) => {
                const bridge = (window as DesktopWindow).sourdaw;
                if (bridge === undefined) {
                    throw new Error('Sourdaw desktop bridge is not available');
                }
                return bridge.invoke('scan_plugins', [[root], false]);
            }, scanRoot),
        SCAN_TIMEOUT_MS
    );
    const { id, path: actual } = findHarnessPlugin(scan);
    const expected = await realpath(pluginPath);
    // Rust canonicalization returns a verbatim namespace path on Windows.
    assert(
        actual === expected || actual === toNamespacedPath(expected),
        'scan_plugins must return the installed fixture'
    );
    return id;
}

function invokeNative(page: Page, command: string, args: string[]): Promise<unknown> {
    return step(`invoke ${command} through native IPC`, () =>
        page.evaluate(
            (request) => {
                const bridge = (window as DesktopWindow).sourdaw;
                if (bridge === undefined) {
                    throw new Error('Sourdaw desktop bridge is not available');
                }
                return bridge.invoke(request.command, request.args);
            },
            { command, args }
        )
    );
}

/** Whether the harness reported that the X server holds its window inside the host's. */
export function confirmsHarnessEmbedding(output: string): boolean {
    return /^\[harness-tone\] editor embedded in parent 0x[0-9a-f]+$/mu.test(output);
}

/** Runs `cleanUp` after `work` either way. When both fail, the failure of `work` is the one thrown. */
export async function runThenCleanUp(work: () => Promise<void>, cleanUp: () => Promise<void>): Promise<void> {
    try {
        await work();
    } catch (error) {
        await cleanUp().catch((cleanUpError: unknown) => {
            console.error('Cleaning up after that failure also failed', cleanUpError);
        });
        throw error;
    }
    await cleanUp();
}

async function unloadHarnessPlugin(page: Page): Promise<void> {
    const reply = await invokeNative(page, 'unload_plugin', [HARNESS_INSTANCE_ID]);
    assert(
        reply !== null && typeof reply === 'object' && 'errors' in reply && Array.isArray(reply.errors),
        'unload_plugin returned no error list'
    );
    assert.deepEqual(reply.errors, [], 'unload_plugin could not release the harness plugin');
}

/** stderr arrives after the command's answer, so the line is waited for. */
async function awaitHarnessEmbedding(output: () => string): Promise<void> {
    await step('confirm the harness editor embedded', async (startedAt) => {
        while (!confirmsHarnessEmbedding(output())) {
            assert(
                Date.now() - startedAt < EMBEDDING_TIMEOUT_MS,
                'embedding was never confirmed: the harness did not report a window inside the host window'
            );
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    });
}

/** `open_plugin_gui` succeeds without `set_parent`, so only the harness's own report proves embedding. */
async function verifyNativePluginEditor(page: Page, pluginId: string, output: () => string): Promise<void> {
    await invokeNative(page, 'load_plugin', [pluginId, HARNESS_INSTANCE_ID]);
    await runThenCleanUp(
        async () => {
            const editor = await invokeNative(page, 'open_plugin_gui', [HARNESS_INSTANCE_ID]);
            assert.deepEqual(
                editor,
                { has_gui: true, is_open: true, ...HARNESS_EDITOR_SIZE },
                'open_plugin_gui did not answer with the harness editor'
            );
            await awaitHarnessEmbedding(output);
        },
        () =>
            runThenCleanUp(
                async () => {
                    await invokeNative(page, 'close_plugin_gui', [HARNESS_INSTANCE_ID]);
                },
                () => unloadHarnessPlugin(page)
            )
    );
}

/** `commandLine` and `environment` are a process's `/proc` files as read. */
export function verifyLaunchReachedBrowser(
    launch: PackagedLaunchOptions,
    observed: { commandLine: string; environment: string }
): void {
    // Chromium may rewrite its title into one space-separated string.
    const args = observed.commandLine.split(/[\0 ]/u);
    for (const arg of launch.args ?? []) {
        assert(args.includes(arg), `the browser process is running without ${arg}`);
    }
    const environment = observed.environment.split('\0');
    for (const [name, value] of Object.entries(launch.env ?? {})) {
        assert(environment.includes(`${name}=${value}`), `the browser process is running without ${name}=${value}`);
    }
}

export function verifyAppImageMount(expectedAppImage: string, observed: AppImageMount): string {
    assert.equal(observed.appImage, expectedAppImage, 'browser APPIMAGE does not identify the copied package');
    assert(
        isAbsolute(observed.appDir) && dirname(observed.executable) === observed.appDir,
        'browser executable did not run from its AppImage mount root'
    );
    assert.match(observed.filesystem, /^fuse(?:\.[\w.-]+)?$/u, 'browser mount must use FUSE');
    return observed.filesystem;
}

async function readMountedAppImage(page: Page, artifact: string): Promise<DirectAppImageMountEvidence> {
    const browser = page.context().browser();
    assert(browser !== null, 'expected a browser CDP connection for the direct AppImage');
    const session = await browser.newBrowserCDPSession();
    try {
        const { processInfo } = await session.send('SystemInfo.getProcessInfo');
        const pid = processInfo.find((process) => process.type === 'browser')?.id;
        assert(pid !== undefined && Number.isSafeInteger(pid) && pid > 0, 'CDP did not report a browser PID');
        const proc = `/proc/${pid}`;
        const executable = await readlink(join(proc, 'exe'));
        const rawEnvironment = await readFile(join(proc, 'environ'), 'utf8');
        verifyLaunchReachedBrowser(X11_FLAG_UNDER_WAYLAND, {
            commandLine: await readFile(join(proc, 'cmdline'), 'utf8'),
            environment: rawEnvironment,
        });
        const environment = rawEnvironment.split('\0');
        const appDir = environment.find((entry) => entry.startsWith('APPDIR='))?.slice('APPDIR='.length);
        const appImage = environment.find((entry) => entry.startsWith('APPIMAGE='))?.slice('APPIMAGE='.length);
        assert(appDir !== undefined && isAbsolute(appDir), 'browser APPDIR must identify an absolute mount root');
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
        const runtimeProvenance = await readPackagedRuntimeProvenance(executable, FORMATS.appimage);
        return { filesystem: observedFilesystem, runtimeProvenance };
    } finally {
        await session.detach();
    }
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
    observeMount?: (page: Page) => Promise<DirectAppImageMountEvidence>,
    launchOptions?: PackagedLaunchOptions
): Promise<{
    mount: DirectAppImageMountEvidence | undefined;
    output: PackagedAppOutput | undefined;
    launchCompleted: true;
}> {
    await access(binary, constants.X_OK);
    const app = await launchPackagedApp(binary, join(scratch, 'profile'), diagnostics, scratch, launchOptions);
    let mount: DirectAppImageMountEvidence | undefined;
    let output: PackagedAppOutput | undefined;
    try {
        await waitForVisibleLaunchScreen(app.page, STARTUP_TIMEOUT_MS);
        assert(app.page.url().startsWith(RENDERER_URL_PREFIX), 'expected the packaged app:// renderer');
        await verifyBundledSample(app.page);
        const pluginId = await verifyNativePluginScan(app.page, pluginPath);
        // Only the Linux runner has a display whose window handles this proves.
        if (process.platform === 'linux') {
            await verifyNativePluginEditor(app.page, pluginId, app.output);
        }
        mount = await observeMount?.(app.page);
    } finally {
        try {
            if (observeMount === undefined) {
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
    return { mount, output, launchCompleted: true };
}

async function verifyDirectAppImage(
    copy: string,
    artifact: PackageArtifact,
    scratch: string,
    diagnostics: Diagnostics
): Promise<DirectAppImageEvidence> {
    await checkDirectAppImagePrerequisites();
    console.log(`Executing copied AppImage ${artifact.name} (${artifact.sha256})`);
    const { mount, output } = await withFreshHarnessPlugin((pluginPath) =>
        verifyInstalledApp(
            copy,
            scratch,
            pluginPath,
            diagnostics,
            (page) =>
                step('verify the live AppImage FUSE mount and runtime files', () => readMountedAppImage(page, copy)),
            X11_FLAG_UNDER_WAYLAND
        )
    );
    assert(mount !== undefined, 'direct launch must observe the running AppImage mount');
    return { ...mount, output };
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
        editorSession: 'XDG_SESSION_TYPE=wayland under Xvfb with --ozone-platform=x11, not a real Wayland session',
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
        try {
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
        } finally {
            await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
        }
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
        await publishSelectedLegalPayload(receipts, head, format, target, artifact, legalPayload);
    }
}

if (import.meta.main) {
    await main();
}
