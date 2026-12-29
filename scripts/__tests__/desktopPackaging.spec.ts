import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { FuseState, FuseV1Options, FuseVersion, flipFuses, getCurrentFuseWire } from '@electron/fuses';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ELECTRON_RUNTIME_CONTRACT } from '../electronRuntimeContract';
import {
    afterPack,
    createAfterPack,
    REQUIRED_FUSES,
    resolvePackagedResourcesPath,
    type AfterPackContext,
} from '../flipElectronFuses';
import { verifyAppImageMount } from '../linuxAppImageSmoke';
import { capturePackagedAppOutput, packagedLaunchCommand, verifyLaunchReachedBrowser } from '../packagedAppSession';
import { confirmsHarnessEmbedding, runThenCleanUp } from '../packagedHarnessPlugin';
import { directAppImageReceipt, packageReceipt, readPackagedRuntimeProvenance } from '../smokeDesktopPackage';

vi.mock('@electron/fuses', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@electron/fuses')>()),
    flipFuses: vi.fn(),
    getCurrentFuseWire: vi.fn(),
}));

const roots: string[] = [];
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

function macho(addon: boolean): Buffer {
    const bytes = Buffer.alloc(256);
    bytes.writeUInt32LE(0xfeedfacf, 0);
    bytes.writeUInt32LE(0x0100000c, 4);
    bytes.writeUInt32LE(addon ? 6 : 2, 12);
    bytes.writeUInt32LE(2, 16);
    bytes.writeUInt32LE(96, 20);
    bytes.writeUInt32LE(0x32, 32);
    bytes.writeUInt32LE(24, 36);
    bytes.writeUInt32LE(1, 40);
    bytes.writeUInt32LE(0x19, 56);
    bytes.writeUInt32LE(72, 60);
    bytes.writeBigUInt64LE(256n, 104);
    return bytes;
}

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-after-pack-'));
    roots.push(root);
    const context: AfterPackContext = {
        appOutDir: root,
        electronPlatformName: 'darwin',
        arch: 3,
        packager: { appInfo: { productFilename: 'Sourdaw' } },
    };
    const resources = resolvePackagedResourcesPath(context);
    mkdirSync(join(resources, 'legal'), { recursive: true });
    writeFileSync(join(resources, 'sourdaw-native.node'), macho(true));
    writeFileSync(join(resources, 'sourdaw-plugin-scan-helper'), macho(false), { mode: 0o755 });
    writeFileSync(join(resources, 'legal/electron-LICENSE.txt'), 'license');
    writeFileSync(join(resources, 'legal/electron-LICENSES.chromium.html'), 'notices');
    const ffmpegBytes = 'non-proprietary ffmpeg library';
    const packagedFfmpeg = join(
        context.appOutDir,
        'Sourdaw.app',
        'Contents',
        'Frameworks',
        'Electron Framework.framework',
        'Versions',
        'A',
        'Libraries',
        'libffmpeg.dylib'
    );
    mkdirSync(dirname(packagedFfmpeg), { recursive: true });
    writeFileSync(packagedFfmpeg, ffmpegBytes);
    const contract = {
        ...ELECTRON_RUNTIME_CONTRACT,
        licenseSha256: digest('license'),
        targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => ({
            ...target,
            noticesSha256: digest('notices'),
            ffmpegSha256: digest(ffmpegBytes),
        })),
    };
    return { context, resources, packagedFfmpeg, hook: createAfterPack(contract) };
}

beforeEach(() => {
    vi.mocked(flipFuses).mockResolvedValue(0);
    const wire = {
        version: FuseVersion.V1 as const,
        ...Object.fromEntries(
            Array.from(REQUIRED_FUSES, ([fuse, enabled]) => [fuse, enabled ? FuseState.ENABLE : FuseState.DISABLE])
        ),
    };
    vi.mocked(getCurrentFuseWire).mockResolvedValue(wire);
});

afterEach(() => {
    vi.clearAllMocks();
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('desktop afterPack native admission and hardening', () => {
    for (const artifact of ['sourdaw-native.node', 'sourdaw-plugin-scan-helper']) {
        it(`rejects foreign ${artifact} before fuse mutation`, async () => {
            const { context, resources, hook } = fixture();
            const foreign = macho(artifact.endsWith('.node'));
            foreign.writeUInt32LE(0x01000007, 4);
            writeFileSync(join(resources, artifact), foreign);

            await expect(hook(context)).rejects.toThrow(new RegExp(`${artifact}.*darwin/arm64`));
            expect(flipFuses).not.toHaveBeenCalled();
            expect(getCurrentFuseWire).not.toHaveBeenCalled();
        });
    }

    it('keeps the named electron-builder hook guarded', async () => {
        const { context, resources } = fixture();
        writeFileSync(join(resources, 'sourdaw-native.node'), Buffer.from('wrong target'));
        await expect(afterPack(context)).rejects.toThrow(/sourdaw-native.node.*darwin\/arm64/);
        expect(flipFuses).not.toHaveBeenCalled();
    });

    it('flips and reads back required fuses after matching native and legal bytes', async () => {
        const { context, hook } = fixture();
        await expect(hook(context)).resolves.toBeUndefined();
        const binary = join(context.appOutDir, 'Sourdaw.app');
        expect(flipFuses).toHaveBeenCalledExactlyOnceWith(binary, {
            version: FuseVersion.V1,
            ...Object.fromEntries(REQUIRED_FUSES),
        });
        expect(getCurrentFuseWire).toHaveBeenCalledExactlyOnceWith(binary);
    });

    it('preserves final staged legal-file refusal before fuse mutation', async () => {
        const { context, resources, hook } = fixture();
        writeFileSync(join(resources, 'legal/electron-LICENSES.chromium.html'), 'tampered');
        await expect(hook(context)).rejects.toThrow(
            'electron-LICENSES.chromium.html changed after Electron extraction'
        );
        expect(flipFuses).not.toHaveBeenCalled();
    });

    it('refuses packaged libffmpeg that differs from the pin before fuse mutation', async () => {
        const { context, packagedFfmpeg, hook } = fixture();
        writeFileSync(packagedFfmpeg, 'stock libffmpeg with proprietary decoders');
        await expect(hook(context)).rejects.toThrow(
            'Packaged Electron FFmpeg does not match the pinned non-proprietary member digest'
        );
        expect(flipFuses).not.toHaveBeenCalled();
        expect(getCurrentFuseWire).not.toHaveBeenCalled();
    });

    it('preserves fuse readback refusal', async () => {
        const { context, hook } = fixture();
        vi.mocked(getCurrentFuseWire).mockResolvedValue({
            version: FuseVersion.V1,
            [FuseV1Options.RunAsNode]: FuseState.ENABLE,
        });
        await expect(hook(context)).rejects.toThrow(/Electron fuses were not applied.*RunAsNode/);
    });
});

describe('portable desktop build inputs', () => {
    it('should remove only the renderer sample copy using Node from the desktop build entry point', () => {
        const manifest: unknown = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
        if (manifest === null || typeof manifest !== 'object' || !('scripts' in manifest)) {
            throw new Error('package.json must define scripts');
        }
        const { scripts } = manifest;
        if (
            scripts === null ||
            typeof scripts !== 'object' ||
            !('desktop:build' in scripts) ||
            typeof scripts['desktop:build'] !== 'string'
        ) {
            throw new Error('package.json must define a desktop:build command');
        }
        const commands = scripts['desktop:build'].split(' && ');
        const cleanup = commands.find((command) => command.includes('dist/samples'));
        const expression = /^node -e "([^"]+)"$/u.exec(cleanup ?? '')?.[1];
        if (expression === undefined) {
            throw new Error(`desktop:build must clean dist/samples with Node, got ${String(cleanup)}`);
        }

        const root = mkdtempSync(join(tmpdir(), 'sourdaw-desktop-build-'));
        roots.push(root);
        for (const directory of ['dist/samples', 'dist/assets', 'public/samples']) {
            mkdirSync(join(root, directory), { recursive: true });
            writeFileSync(join(root, directory, 'fixture'), directory);
        }

        execFileSync(process.execPath, ['-e', expression], { cwd: root });
        expect(existsSync(join(root, 'dist/samples'))).toBe(false);
        expect(readFileSync(join(root, 'dist/assets/fixture'), 'utf8')).toBe('dist/assets');
        expect(readFileSync(join(root, 'public/samples/fixture'), 'utf8')).toBe('public/samples');
        expect(() => execFileSync(process.execPath, ['-e', expression], { cwd: root })).not.toThrow();
    });

    it('should select the archiver from the toolchain without a machine-specific target override', () => {
        const config = parse(readFileSync(join(process.cwd(), '.cargo', 'config.toml'), 'utf8'));
        for (const target of Object.values(config.target ?? {})) {
            expect(target).not.toHaveProperty('ar');
        }
    });
});

describe('installed desktop runtime provenance', () => {
    const layouts = [
        {
            platform: 'darwin',
            arch: 'arm64',
            launch: 'Contents/MacOS/Sourdaw',
            formats: ['dmg', 'zip'],
            library: 'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
            legal: 'Contents/Resources/legal',
        },
        {
            platform: 'win32',
            arch: 'x64',
            launch: 'Sourdaw.exe',
            formats: ['nsis'],
            library: 'ffmpeg.dll',
            legal: 'resources/legal',
        },
        {
            platform: 'linux',
            arch: 'x64',
            launch: 'AppRun',
            formats: ['appimage'],
            library: 'libffmpeg.so',
            legal: 'resources/legal',
        },
    ] as const;

    function installedFixture(layout: (typeof layouts)[number]) {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-installed-package-'));
        roots.push(root);
        const legal = join(root, layout.legal);
        const library = join(root, layout.library);
        mkdirSync(legal, { recursive: true });
        mkdirSync(dirname(library), { recursive: true });
        writeFileSync(library, `${layout.platform} library`);
        const sourceLegal = join(root, 'source-legal');
        const publicNotices = {
            'Apache-TVM/3rdparty/tvm-ffi/NOTICE': 'nested model notice',
            'Apache-2.0.txt': 'project license',
            'DEPENDENCY-LICENSES.txt': 'dependency notices',
            'ELECTRON-SOURCES.json': 'electron source manifest',
            'RELINKING.md': 'relinking directions',
            'SOURDAW-NOTICE.txt': 'project notices',
            'THIRD-PARTY-NOTICES.md': 'third-party notices',
        };
        const notices = {
            ...publicNotices,
            'electron-LICENSE.txt': 'electron license',
            'electron-LICENSES.chromium.html': 'chromium notices',
        };
        for (const [directory, assets] of [
            [sourceLegal, publicNotices],
            [legal, notices],
        ] as const) {
            for (const [name, contents] of Object.entries(assets)) {
                const path = join(directory, name);
                mkdirSync(dirname(path), { recursive: true });
                writeFileSync(path, contents);
            }
        }
        const noticeDigest = digest(notices['electron-LICENSES.chromium.html']);
        const contract = {
            ...ELECTRON_RUNTIME_CONTRACT,
            licenseSha256: digest(notices['electron-LICENSE.txt']),
            targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => ({
                ...target,
                noticesSha256:
                    target.platform === layout.platform && target.arch === layout.arch
                        ? noticeDigest
                        : target.noticesSha256,
            })),
        };
        return { binary: join(root, layout.launch), contract, legal, library, notices, sourceLegal };
    }

    it.each(layouts)('records the FFmpeg and legal file digests from the $platform installation', async (layout) => {
        const { binary, contract, notices, sourceLegal } = installedFixture(layout);
        const result = await readPackagedRuntimeProvenance(binary, layout, contract, sourceLegal);
        expect(result).toEqual({
            electronRevision: contract.revision,
            ffmpegRevision: contract.ffmpeg.revision,
            files: expect.arrayContaining([
                { path: layout.library, sha256: digest(`${layout.platform} library`) },
                ...Object.entries(notices).map(([name, contents]) => ({
                    path: `${layout.legal}/${name}`,
                    sha256: digest(contents),
                })),
            ]),
        });
        expect(result.files).toHaveLength(10);
        for (const format of layout.formats) {
            const head = 'a'.repeat(40);
            const artifact = { name: format, sha256: digest(format) };
            expect(packageReceipt(head, format, 'passed', artifact, result)).toMatchObject({
                head,
                format,
                artifact,
                status: 'passed',
                runtimeProvenance: result,
            });
        }
    });

    it('refuses an installed Chromium notice that differs from the pinned target', async () => {
        const layout = layouts[1];
        const { binary, contract, legal, sourceLegal } = installedFixture(layout);
        writeFileSync(join(legal, 'electron-LICENSES.chromium.html'), 'different notices');
        await expect(readPackagedRuntimeProvenance(binary, layout, contract, sourceLegal)).rejects.toThrow(
            'electron-LICENSES.chromium.html does not match the pinned Electron runtime'
        );
    });

    it('refuses a missing nested model notice', async () => {
        const layout = layouts[2];
        const { binary, contract, legal, sourceLegal } = installedFixture(layout);
        unlinkSync(join(legal, 'Apache-TVM/3rdparty/tvm-ffi/NOTICE'));
        await expect(readPackagedRuntimeProvenance(binary, layout, contract, sourceLegal)).rejects.toThrow(
            'packaged legal files must match the source legal tree and Electron notices'
        );
    });

    it('refuses a modified nested model notice', async () => {
        const layout = layouts[1];
        const { binary, contract, legal, sourceLegal } = installedFixture(layout);
        writeFileSync(join(legal, 'Apache-TVM/3rdparty/tvm-ffi/NOTICE'), 'different model notice');
        await expect(readPackagedRuntimeProvenance(binary, layout, contract, sourceLegal)).rejects.toThrow(
            'Apache-TVM/3rdparty/tvm-ffi/NOTICE does not match the source legal file'
        );
    });

    it('refuses an empty installed FFmpeg library', async () => {
        const layout = layouts[2];
        const { binary, contract, library, sourceLegal } = installedFixture(layout);
        writeFileSync(library, '');
        await expect(readPackagedRuntimeProvenance(binary, layout, contract, sourceLegal)).rejects.toThrow(
            'libffmpeg.so: expected a nonempty packaged file'
        );
    });
});

describe('AppImage mount and package smoke evidence', () => {
    const mount = '/tmp/.mount_sourda123456';
    const appImage = '/tmp/sourdaw-package-A/Sourdaw.AppImage';
    const observed = {
        executable: `${mount}/sourdaw`,
        appDir: mount,
        appImage,
        filesystem: 'fuse.Sourdaw',
    };
    const head = 'a'.repeat(40);
    const artifact = { name: 'Sourdaw.AppImage', sha256: digest(appImage) };
    const runner = { os: 'Ubuntu 22.04.5 LTS', kernel: '6.8.0-1045-azure' };
    const provenance = { electronRevision: 'electron', ffmpegRevision: 'ffmpeg', files: [] };
    const spawnToFirstPageMs = { automatic: 2100, fallback: 1800 };

    it('attributes the live FUSE mount to the selected AppImage', () => {
        expect(verifyAppImageMount(appImage, observed)).toBe('fuse.Sourdaw');
    });

    it('rejects an extracted executable even when AppImage environment points at a FUSE mount', () => {
        expect(() => verifyAppImageMount(appImage, { ...observed, executable: '/tmp/squashfs-root/sourdaw' })).toThrow(
            'browser executable'
        );
    });

    it('rejects a non-FUSE mount with the expected executable and artifact paths', () => {
        expect(() => verifyAppImageMount(appImage, { ...observed, filesystem: 'ext4' })).toThrow('FUSE');
    });

    it('rejects a mounted executable that identifies a different AppImage with the same name', () => {
        expect(() =>
            verifyAppImageMount(appImage, { ...observed, appImage: '/tmp/sourdaw-package-B/Sourdaw.AppImage' })
        ).toThrow('APPIMAGE');
    });

    const runtimeLine = 'SOURDAW-PACKAGED-RUNTIME node=24.23.0 electron=45.6.1\n';

    async function launcherOutput(stdout: string, stderr: string) {
        const child = spawn(
            process.execPath,
            ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write(process.argv[2]);', stdout, stderr],
            { stdio: ['ignore', 'pipe', 'pipe'] }
        );
        const capture = capturePackagedAppOutput(child);
        expect(await once(child, 'exit')).toEqual([0, null]);
        const output = await capture.outputAfterClose();
        expect(output).toEqual({ stdout, stderr });
        return output;
    }

    it('withholds incomplete capture when the launcher keeps its output open', async () => {
        const child = spawn(
            process.execPath,
            ['-e', 'process.stdout.write(process.argv[1]); process.stdin.resume();', runtimeLine],
            { stdio: ['pipe', 'pipe', 'pipe'] }
        );
        const capture = capturePackagedAppOutput(child);
        const closed = once(child, 'close');
        try {
            await vi.waitFor(() => expect(capture.output()).toBe(runtimeLine));
            expect(await capture.outputAfterClose(25)).toBeUndefined();
        } finally {
            child.stdin.end();
            await closed;
        }
    });

    it.each(['dmg', 'zip', 'nsis', 'appimage'] as const)(
        'binds the captured runtime observation to the %s receipt',
        async (format) => {
            const line = format === 'nsis' ? runtimeLine.replaceAll('\n', '\r\n') : runtimeLine;
            const output = await launcherOutput(line, 'unrelated diagnostic\n');
            const receipt = packageReceipt(head, format, 'passed', artifact, provenance, output);
            expect(receipt).toMatchObject({
                runtimeObservation: {
                    node: '24.23.0',
                    electron: '45.6.1',
                    channel: 'stdout',
                    artifactSha256: artifact.sha256,
                    head,
                    platform: receipt.platform,
                    arch: receipt.arch,
                    launchMethod: receipt.launchMethod,
                },
            });
        }
    );

    it('binds the direct-FUSE runtime observation to its own launch method', async () => {
        const output = await launcherOutput(runtimeLine, '');
        expect(
            directAppImageReceipt(head, artifact, runner, {
                filesystem: 'fuse.Sourdaw',
                runtimeProvenance: provenance,
                spawnToFirstPageMs,
                output,
            })
        ).toMatchObject({
            runtimeObservation: {
                node: '24.23.0',
                electron: '45.6.1',
                channel: 'stdout',
                artifactSha256: artifact.sha256,
                head,
                platform: 'linux',
                arch: 'x64',
                launchMethod: 'execute AppImage via FUSE under Xvfb in CI',
            },
        });
    });

    it.each([
        ['missing', '', ''],
        ['malformed', runtimeLine.replace('24.23.0', '24.23'), ''],
        ['unterminated', runtimeLine.trimEnd(), ''],
        ['duplicate', runtimeLine + runtimeLine, ''],
        ['valid plus malformed', `${runtimeLine}SOURDAW-PACKAGED-RUNTIME?\n`, ''],
        ['valid plus truncated', `${runtimeLine}SOURDAW-PACKAGED-RUNTIME`, ''],
        ['stderr only', '', runtimeLine],
        ['stderr decoy', runtimeLine, runtimeLine],
    ])(
        'keeps legacy smoke passing without a runtime observation when launcher output is %s',
        async (_name, stdout, stderr) => {
            const output = await launcherOutput(stdout, stderr);
            const receipt = packageReceipt(head, 'appimage', 'passed', artifact, provenance, output);
            expect(receipt).toHaveProperty('status', 'passed');
            expect(receipt).not.toHaveProperty('runtimeObservation');
        }
    );

    it('records direct evidence separately from the release verifier’s extracted receipt', () => {
        const extracted = packageReceipt(head, 'appimage', 'passed', artifact, provenance);
        expect(extracted).toMatchObject({
            artifact,
            format: 'appimage',
            launchMethod: 'AppImage --appimage-extract, then AppRun under Xvfb in CI',
        });
        expect(
            directAppImageReceipt(head, artifact, runner, {
                filesystem: 'fuse.Sourdaw',
                runtimeProvenance: provenance,
                spawnToFirstPageMs,
            })
        ).toMatchObject({
            artifact,
            format: 'appimage',
            launchMethod: 'execute AppImage via FUSE under Xvfb in CI',
            requestedMode: 'direct-fuse',
            runner,
            status: 'passed',
            filesystem: 'fuse.Sourdaw',
            editorSession:
                'XDG_SESSION_TYPE=wayland with Weston nested in Xvfb, not a real Wayland desktop: no platform flag passed, the app restarted itself on X11 and the editor embedded',
            fallbackSession:
                'XDG_SESSION_TYPE=wayland with Weston nested in Xvfb, not a real Wayland desktop: DISPLAY named no X server, the app stayed on Wayland and refused the editor',
            spawnToFirstPageMs: { automatic: 2100, fallback: 1800 },
            runtimeProvenance: provenance,
            renderer: 'launch-screen',
            rendererUrlPrefix: 'app://sourdaw/',
            sample: 'app://sourdaw/samples/levain/bassoon/PSBassoon_A1_v1_1.wav',
            nativeIpc: 'is_scan_path_authorized returned true',
            plugin: { descriptorId: 'com.sourdaw.harness-tone', format: 'clap', matchesInstalledFixture: true },
        });
        expect(directAppImageReceipt(head, artifact, runner, undefined)).toEqual({
            head,
            platform: 'linux',
            arch: 'x64',
            format: 'appimage',
            launchMethod: 'execute AppImage via FUSE under Xvfb in CI',
            requestedMode: 'direct-fuse',
            status: 'failed',
            artifact,
            runner,
        });
    });
});

describe('packagedLaunchCommand', () => {
    const shared = ['--remote-debugging-port=9222', '--user-data-dir=/tmp/profile'];

    it('spawns with the shared arguments and the inherited environment when nothing is added', () => {
        const command = packagedLaunchCommand(9222, '/tmp/profile', { PATH: '/usr/bin' });

        expect(command).toEqual({ args: shared, env: { PATH: '/usr/bin' }, dropped: [] });
    });

    it('adds the launch arguments and environment, stripping payload overrides from the result', () => {
        const command = packagedLaunchCommand(
            9222,
            '/tmp/profile',
            { PATH: '/usr/bin', XDG_SESSION_TYPE: 'x11' },
            {
                args: ['--ozone-platform=x11'],
                env: { XDG_SESSION_TYPE: 'wayland', SOURDAW_NATIVE_ADDON: '/tmp/other.node' },
            }
        );

        expect(command).toEqual({
            args: [...shared, '--ozone-platform=x11'],
            env: { PATH: '/usr/bin', XDG_SESSION_TYPE: 'wayland' },
            dropped: ['SOURDAW_NATIVE_ADDON'],
        });
    });
});

describe('harness editor embedding report', () => {
    it('is confirmed by the success line among other output', () => {
        const output = 'booting\npartial\n[harness-tone] editor embedded in parent 0x2e00004\nshutting down\n';

        expect(confirmsHarnessEmbedding(output)).toBe(true);
    });

    it('is not confirmed by the failure line', () => {
        const output =
            '[harness-tone] set_parent failed for parent 0x2e00004: the X server refused to map the window\n';

        expect(confirmsHarnessEmbedding(output)).toBe(false);
    });
});

describe('verifyLaunchReachedBrowser', () => {
    const launch = { args: ['--ozone-platform=x11'], env: { XDG_SESSION_TYPE: 'wayland' } };
    const commandLine = '/tmp/.mount/sourdaw\0--user-data-dir=/tmp/profile\0--ozone-platform=x11\0';
    const environment = 'APPDIR=/tmp/.mount\0XDG_SESSION_TYPE=wayland\0';

    it.each([
        ['NUL-separated arguments', commandLine],
        ['a rewritten process title', commandLine.replaceAll('\0', ' ')],
    ])('accepts the added argument and environment, with %s', (_name, observed) => {
        expect(() => verifyLaunchReachedBrowser(launch, { commandLine: observed, environment })).not.toThrow();
    });

    it('rejects a browser process that lost the platform flag', () => {
        expect(() =>
            verifyLaunchReachedBrowser(launch, {
                commandLine: '/tmp/.mount/sourdaw\0',
                environment,
            })
        ).toThrow('--ozone-platform=x11');
    });

    it('rejects a browser process that lost the Wayland session type', () => {
        expect(() =>
            verifyLaunchReachedBrowser(launch, {
                commandLine,
                environment: 'XDG_SESSION_TYPE=x11\0',
            })
        ).toThrow('XDG_SESSION_TYPE=wayland');
    });
});

describe('runThenCleanUp', () => {
    it('throws the failure of the work when the cleanup fails too, and logs the other', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const cleanUpError = new Error('unload failed');

        await expect(
            runThenCleanUp(
                () => Promise.reject(new Error('close failed')),
                () => Promise.reject(cleanUpError)
            )
        ).rejects.toThrow('close failed');

        expect(logged).toHaveBeenCalledWith(expect.any(String), cleanUpError);
        logged.mockRestore();
    });

    it('throws the cleanup failure when the work succeeded', async () => {
        await expect(
            runThenCleanUp(
                () => Promise.resolve(),
                () => Promise.reject(new Error('unload failed'))
            )
        ).rejects.toThrow('unload failed');
    });
});
