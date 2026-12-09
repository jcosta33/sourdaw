#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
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
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path';

import { type Page } from 'playwright';

import { type SourdawBridge } from '../electron/channels.ts';
import { PACKAGED_RUNTIME_MARKER, PACKAGED_RUNTIME_VERSION_FIELD } from '../electron/packagedRuntimeVersion.ts';

import { type Diagnostics, emptyDiagnostics, printDiagnostics } from './desktopLatencyDiagnostics.ts';
import { waitForVisibleLaunchScreen } from './desktopLatencyLaunch.ts';
import {
    ELECTRON_RUNTIME_CONTRACT,
    MACOS_ELECTRON_FFMPEG_PATH,
    MACOS_MINIMUM_SYSTEM_VERSION,
    type ElectronReleaseTarget,
    type ElectronRuntimeContract,
} from './electronRuntimeContract.ts';
import { ELECTRON_LEGAL_FILES } from './flipElectronFuses.ts';
import { harnessPluginDestination } from './installHarnessPlugin.ts';
import { launchPackagedApp, step, type PackagedAppOutput } from './packagedAppSession.ts';

const FORMATS = {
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
type Format = keyof typeof FORMATS;
type DesktopWindow = Window & { readonly sourdaw?: SourdawBridge };
type PackageArtifact = { name: string; sha256: string };
type ReceiptStatus = 'passed' | 'failed';
type PackagedRuntimeProvenance = {
    electronRevision: string;
    ffmpegRevision: string;
    files: { path: string; sha256: string }[];
};

const PACKAGED_FFMPEG_PATHS = {
    darwin: MACOS_ELECTRON_FFMPEG_PATH,
    win32: 'ffmpeg.dll',
    linux: 'libffmpeg.so',
} as const;

type AppImageRunner = { os: string; kernel: string };
type AppImageMount = {
    executable: string;
    appDir: string;
    appImage: string | undefined;
    filesystem: string;
};
type DirectAppImageMountEvidence = { filesystem: string; runtimeProvenance: PackagedRuntimeProvenance };
type DirectAppImageEvidence = DirectAppImageMountEvidence & { output?: PackagedAppOutput };
type RuntimeObservation = {
    node: string;
    electron: string;
    channel: 'stdout';
    artifactSha256: string;
    head: string;
    platform: string;
    arch: string;
    launchMethod: string;
};

const STARTUP_TIMEOUT_MS = 45_000;
const SCAN_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 300_000;
const RENDERER_URL_PREFIX = 'app://sourdaw/';
const SAMPLE = 'levain/bassoon/PSBassoon_A1_v1_1.wav';
const SAMPLE_URL = `${RENDERER_URL_PREFIX}samples/${SAMPLE}`;
const PLUGIN_DESCRIPTOR = 'com.sourdaw.harness-tone';

function parseFormat(value: string | undefined): Format {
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

async function sha256(path: string): Promise<string> {
    const hash = createHash('sha256');
    const bytes: AsyncIterable<unknown> = createReadStream(path);
    for await (const chunk of bytes) {
        assert(Buffer.isBuffer(chunk));
        hash.update(chunk);
    }
    return hash.digest('hex');
}

async function legalFileNames(root: string): Promise<string[]> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
        if (entry.isDirectory()) {
            continue;
        }
        assert(entry.isFile(), `legal entry ${entry.name} must be a regular file`);
        names.push(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
    }
    return names.sort();
}

export async function readPackagedRuntimeProvenance(
    binary: string,
    { platform, arch }: Pick<ElectronReleaseTarget, 'platform' | 'arch'>,
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    sourceLegal: string = resolve('public/legal')
): Promise<PackagedRuntimeProvenance> {
    const target = contract.targets.find((entry) => entry.platform === platform && entry.arch === arch);
    assert(target !== undefined, `No packaged Electron runtime contract for ${platform}/${arch}`);
    const mac = platform === 'darwin';
    const root = await realpath(mac ? resolve(dirname(binary), '..', '..') : dirname(binary));
    const legal = mac ? 'Contents/Resources/legal' : 'resources/legal';
    const pinnedNotices = {
        [ELECTRON_LEGAL_FILES.LICENSE]: contract.licenseSha256,
        [ELECTRON_LEGAL_FILES['LICENSES.chromium.html']]: target.noticesSha256,
    };
    const publicNames = await legalFileNames(sourceLegal);
    const expectedNames = [...publicNames, ...Object.keys(pinnedNotices)].sort();
    assert.deepEqual(
        await legalFileNames(join(root, legal)),
        expectedNames,
        'packaged legal files must match the source legal tree and Electron notices'
    );

    const inputs: { path: string; expected?: { sha256: string; origin: string } }[] = [
        { path: PACKAGED_FFMPEG_PATHS[platform] },
        ...Object.entries(pinnedNotices).map(([name, expected]) => ({
            path: `${legal}/${name}`,
            expected: { sha256: expected, origin: 'pinned Electron runtime' },
        })),
    ];
    for (const name of publicNames) {
        inputs.push({
            path: `${legal}/${name}`,
            expected: { sha256: await sha256(join(sourceLegal, name)), origin: 'source legal file' },
        });
    }
    const files = [];
    for (const { path, expected } of inputs) {
        const installed = await realpath(join(root, path));
        const address = relative(root, installed);
        assert(
            !isAbsolute(address) && address !== '..' && !address.startsWith(`..${sep}`),
            `${path} escaped the package`
        );
        const metadata = await stat(installed);
        assert(metadata.isFile() && metadata.size > 0, `${path}: expected a nonempty packaged file`);
        const digest = await sha256(installed);
        if (expected !== undefined) {
            assert.equal(digest, expected.sha256, `${path} does not match the ${expected.origin}`);
        }
        files.push({ path, sha256: digest });
    }
    return { electronRevision: contract.revision, ffmpegRevision: contract.ffmpeg.revision, files };
}

async function verifyMacApp(directory: string, verify: (binary: string) => Promise<void>): Promise<void> {
    const contents = join(directory, 'Sourdaw.app', 'Contents');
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
    await verify(join(contents, 'MacOS', 'Sourdaw'));
}

async function withInstalledPackage(
    format: Format,
    artifact: string,
    scratch: string,
    verify: (binary: string) => Promise<void>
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
            await verify(join(installed, 'Sourdaw.exe'));
            break;
        }
        case 'appimage':
            await chmod(artifact, 0o755);
            // The type-2 runtime extracts its own payload. Starting AppRun directly keeps Electron
            // as the process the shared session owns and can quit; FUSE is not required on the runner.
            execFileSync(artifact, ['--appimage-extract'], { ...options, stdio: ['ignore', 'ignore', 'inherit'] });
            await verify(join(scratch, 'squashfs-root', 'AppRun'));
            break;
    }
}

async function withFreshHarnessPlugin<Result>(verify: (pluginPath: string) => Promise<Result>): Promise<Result> {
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

function findHarnessPluginPath(result: unknown): string {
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
    return plugin.path;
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

async function verifyNativePluginScan(page: Page, pluginPath: string): Promise<void> {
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
    const actual = findHarnessPluginPath(scan);
    const expected = await realpath(pluginPath);
    // Rust canonicalization returns a verbatim namespace path on Windows.
    assert(
        actual === expected || actual === toNamespacedPath(expected),
        'scan_plugins must return the installed fixture'
    );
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
        const environment = (await readFile(join(proc, 'environ'), 'utf8')).split('\0');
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
    observeMount?: (page: Page) => Promise<DirectAppImageMountEvidence>
): Promise<{ mount: DirectAppImageMountEvidence | undefined; output: PackagedAppOutput | undefined }> {
    await access(binary, constants.X_OK);
    const app = await launchPackagedApp(binary, join(scratch, 'profile'), diagnostics, scratch);
    let mount: DirectAppImageMountEvidence | undefined;
    let output: PackagedAppOutput | undefined;
    try {
        await waitForVisibleLaunchScreen(app.page, STARTUP_TIMEOUT_MS);
        assert(app.page.url().startsWith(RENDERER_URL_PREFIX), 'expected the packaged app:// renderer');
        await verifyBundledSample(app.page);
        await verifyNativePluginScan(app.page, pluginPath);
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
    return { mount, output };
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
        verifyInstalledApp(copy, scratch, pluginPath, diagnostics, (page) =>
            step('verify the live AppImage FUSE mount and runtime files', () => readMountedAppImage(page, copy))
        )
    );
    assert(mount !== undefined, 'direct launch must observe the running AppImage mount');
    return { ...mount, output };
}

const RUNTIME_LINE = new RegExp(
    `^${PACKAGED_RUNTIME_MARKER} node=(${PACKAGED_RUNTIME_VERSION_FIELD}) electron=(${PACKAGED_RUNTIME_VERSION_FIELD})\r?$`,
    'u'
);

function bindRuntimeObservation(
    output: PackagedAppOutput | undefined,
    artifact: PackageArtifact | undefined,
    binding: Pick<RuntimeObservation, 'head' | 'platform' | 'arch' | 'launchMethod'>
): { runtimeObservation?: RuntimeObservation } {
    if (output === undefined || artifact === undefined) {
        return {};
    }
    const lines = output.stdout.split('\n');
    const incompleteLine = lines.pop();
    const records = lines.filter((line) => line.includes(PACKAGED_RUNTIME_MARKER));
    const record = records[0];
    const match = records.length === 1 && record !== undefined ? RUNTIME_LINE.exec(record) : null;
    const node = match?.[1];
    const electron = match?.[2];
    if (
        node === undefined ||
        electron === undefined ||
        incompleteLine?.includes(PACKAGED_RUNTIME_MARKER) ||
        output.stderr.includes(PACKAGED_RUNTIME_MARKER)
    ) {
        console.warn('Expected one complete packaged runtime version line on stdout and no marker on stderr.');
        return {};
    }

    const { head, platform, arch, launchMethod } = binding;
    return {
        runtimeObservation: {
            node,
            electron,
            channel: 'stdout',
            artifactSha256: artifact.sha256,
            head,
            platform,
            arch,
            launchMethod,
        },
    };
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
        ...bindRuntimeObservation(output, artifact, receipt),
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
        ...observedLaunchEvidence(evidence.runtimeProvenance),
        ...bindRuntimeObservation(evidence.output, artifact, receipt),
    } as const;
}

async function writeReceipt(
    directory: string,
    name: string,
    receipt: { status: ReceiptStatus; artifact: PackageArtifact | undefined }
): Promise<void> {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${name}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(`${name}: ${receipt.status} ${JSON.stringify(receipt.artifact)}`);
}

async function main(): Promise<void> {
    const format = parseFormat(process.argv[2]);
    const receipts = process.argv[3];
    assert(receipts !== undefined, 'Pass a directory for the package smoke receipts');
    const mode = process.argv[4];
    const directFuse = mode === '--direct-fuse';
    assert(
        mode === undefined || (directFuse && format === 'appimage' && process.argv.length === 5),
        '--direct-fuse is only available for the AppImage smoke'
    );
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
        const scratch = await mkdtemp(join(tmpdir(), 'sourdaw-package-'));
        try {
            const copy = join(scratch, name);
            await copyFile(join(output, name), copy);
            artifact = { name, sha256: await sha256(copy) };
            await withFreshHarnessPlugin((pluginPath) =>
                withInstalledPackage(format, copy, scratch, async (binary) => {
                    runtimeProvenance = await readPackagedRuntimeProvenance(binary, target);
                    const launch = await verifyInstalledApp(binary, scratch, pluginPath, diagnostics);
                    outputAfterLaunch = launch.output;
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
}

if (import.meta.main) {
    await main();
}
