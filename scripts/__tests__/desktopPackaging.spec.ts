import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { packageReceipt, readPackagedRuntimeProvenance } from '../smokeDesktopPackage';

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
    const contract = {
        ...ELECTRON_RUNTIME_CONTRACT,
        licenseSha256: digest('license'),
        targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => ({ ...target, noticesSha256: digest('notices') })),
    };
    return { context, resources, hook: createAfterPack(contract) };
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
