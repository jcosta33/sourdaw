import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createAfterExtract, verifyStagedElectronLegalFiles, type AfterPackContext } from '../flipElectronFuses';

import type { ElectronRuntimeContract } from '../electronRuntimeContract';
import type { ElectronFfmpegExtractContext, ReplaceExtractedElectronFfmpeg } from '../patentFreeElectronFfmpeg';

const roots: string[] = [];

function digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function fixture(): {
    root: string;
    context: AfterPackContext;
    contract: ElectronRuntimeContract;
    replaceFfmpeg: ReplaceExtractedElectronFfmpeg;
    ffmpegContexts: ElectronFfmpegExtractContext[];
} {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-electron-legal-'));
    roots.push(root);
    const contract: ElectronRuntimeContract = {
        schemaVersion: 1,
        package: 'electron',
        version: '1.2.3',
        specifier: '1.2.3',
        integrity: 'sha512-test',
        license: 'MIT',
        repository: 'https://github.com/electron/electron',
        revision: 'a'.repeat(40),
        licenseSha256: digest('license'),
        chromium: {
            version: '4.5.6',
            repository: 'https://chromium.googlesource.com/chromium/src',
            revision: 'b'.repeat(40),
        },
        node: {
            version: 'v7.8.9',
            repository: 'https://github.com/nodejs/node',
            revision: 'c'.repeat(40),
        },
        ffmpeg: {
            repository: 'https://chromium.googlesource.com/chromium/third_party/ffmpeg',
            revision: 'e'.repeat(40),
            license: 'LGPL-2.1-or-later',
        },
        targets: [
            {
                platform: 'darwin',
                arch: 'arm64',
                archive: 'electron-v1.2.3-darwin-arm64.zip',
                sha256: digest('archive'),
                ffmpegArchive: 'ffmpeg-v1.2.3-darwin-arm64.zip',
                ffmpegArchiveSha256: digest('darwin-ffmpeg-archive'),
                ffmpegSha256: digest('darwin-ffmpeg'),
                noticesSha256: digest('darwin-arm64-notices'),
            },
            {
                platform: 'linux',
                arch: 'x64',
                archive: 'electron-v1.2.3-linux-x64.zip',
                sha256: digest('linux-archive'),
                ffmpegArchive: 'ffmpeg-v1.2.3-linux-x64.zip',
                ffmpegArchiveSha256: digest('linux-ffmpeg-archive'),
                ffmpegSha256: digest('linux-ffmpeg'),
                noticesSha256: digest('linux-x64-notices'),
            },
            {
                platform: 'linux',
                arch: 'arm64',
                archive: 'electron-v1.2.3-linux-arm64.zip',
                sha256: digest('linux-arm64-archive'),
                ffmpegArchive: 'ffmpeg-v1.2.3-linux-arm64.zip',
                ffmpegArchiveSha256: digest('linux-arm64-ffmpeg-archive'),
                ffmpegSha256: digest('linux-arm64-ffmpeg'),
                noticesSha256: digest('linux-arm64-notices'),
            },
            {
                platform: 'win32',
                arch: 'x64',
                archive: 'electron-v1.2.3-win32-x64.zip',
                sha256: digest('windows-archive'),
                ffmpegArchive: 'ffmpeg-v1.2.3-win32-x64.zip',
                ffmpegArchiveSha256: digest('win32-ffmpeg-archive'),
                ffmpegSha256: digest('win32-ffmpeg'),
                noticesSha256: digest('win32-x64-notices'),
            },
        ],
    };
    const ffmpegContexts: ElectronFfmpegExtractContext[] = [];
    return {
        root,
        contract,
        ffmpegContexts,
        replaceFfmpeg: (context) => {
            ffmpegContexts.push(context);
            return Promise.resolve();
        },
        context: {
            appOutDir: join(root, 'out'),
            electronPlatformName: 'darwin',
            arch: 3,
            packager: { appInfo: { productFilename: 'Sourdaw' } },
        },
    };
}

function postCleanupSourceRoot(context: AfterPackContext): string {
    if (context.electronPlatformName === 'darwin' || context.electronPlatformName === 'mas') {
        return join(context.appOutDir, 'Electron.app/Contents/Resources');
    }
    return context.appOutDir;
}

function writePostCleanupFiles(context: AfterPackContext, notices = 'darwin-arm64-notices'): string {
    const source = postCleanupSourceRoot(context);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'LICENSE.electron.txt'), 'license');
    writeFileSync(join(source, 'LICENSES.chromium.html'), notices);
    return source;
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('Electron legal-file staging', () => {
    it.each([
        {
            platform: 'darwin',
            arch: 3,
            source: 'Electron.app/Contents/Resources',
            final: 'Sourdaw.app/Contents/Resources',
            notices: 'darwin-arm64-notices',
        },
        { platform: 'win32', arch: 1, source: 'resources', final: 'resources', notices: 'win32-x64-notices' },
        { platform: 'linux', arch: 1, source: 'resources', final: 'resources', notices: 'linux-x64-notices' },
        { platform: 'linux', arch: 3, source: 'resources', final: 'resources', notices: 'linux-arm64-notices' },
    ])('stages and verifies post-cleanup files for $platform', async ({ platform, arch, source, final, notices }) => {
        const { context, contract, replaceFfmpeg, ffmpegContexts } = fixture();
        const target = { ...context, electronPlatformName: platform, arch };
        writePostCleanupFiles(target, notices);

        await createAfterExtract(contract, replaceFfmpeg)(target);

        const legal = join(target.appOutDir, source, 'legal');
        expect(readFileSync(join(legal, 'electron-LICENSE.txt'), 'utf8')).toBe('license');
        expect(readFileSync(join(legal, 'electron-LICENSES.chromium.html'), 'utf8')).toBe(notices);
        expect(ffmpegContexts).toEqual([target]);
        if (platform === 'darwin') {
            renameSync(join(target.appOutDir, 'Electron.app'), join(target.appOutDir, 'Sourdaw.app'));
        }
        expect(readFileSync(join(target.appOutDir, final, 'legal/electron-LICENSE.txt'), 'utf8')).toBe('license');
        await expect(verifyStagedElectronLegalFiles(target, contract)).resolves.toBeUndefined();
    });

    it.each(['LICENSE.electron.txt', 'LICENSES.chromium.html'])('rejects altered upstream %s', async (name) => {
        const { context, contract, replaceFfmpeg, ffmpegContexts } = fixture();
        const source = writePostCleanupFiles(context);
        writeFileSync(join(source, name), 'different');

        await expect(createAfterExtract(contract, replaceFfmpeg)(context)).rejects.toThrow(
            `${name} does not match Electron 1.2.3`
        );
        expect(ffmpegContexts).toEqual([]);
    });

    it.each(['LICENSE.electron.txt', 'LICENSES.chromium.html'])('rejects missing upstream %s', async (name) => {
        const { context, contract, replaceFfmpeg, ffmpegContexts } = fixture();
        const source = writePostCleanupFiles(context);
        unlinkSync(join(source, name));

        await expect(createAfterExtract(contract, replaceFfmpeg)(context)).rejects.toMatchObject({
            code: 'ENOENT',
            path: join(source, name),
        });
        expect(ffmpegContexts).toEqual([]);
    });

    it('rejects legal files changed after extraction', async () => {
        const { root, context, contract } = fixture();
        const legal = join(root, 'out/Sourdaw.app/Contents/Resources/legal');
        mkdirSync(legal, { recursive: true });
        writeFileSync(join(legal, 'electron-LICENSE.txt'), 'license');
        writeFileSync(join(legal, 'electron-LICENSES.chromium.html'), 'different');

        await expect(verifyStagedElectronLegalFiles(context, contract)).rejects.toThrow(
            'electron-LICENSES.chromium.html changed after Electron extraction'
        );
    });

    it.each([
        { platform: 'darwin', arch: 1 },
        { platform: 'mas', arch: 3 },
        { platform: 'freebsd', arch: 1 },
    ])('rejects unpinned $platform/$arch', async ({ platform, arch }) => {
        const { context, contract, replaceFfmpeg, ffmpegContexts } = fixture();
        await expect(
            createAfterExtract(contract, replaceFfmpeg)({ ...context, electronPlatformName: platform, arch })
        ).rejects.toThrow(`Electron legal-file contract has no ${platform}/${String(arch)} target`);
        expect(ffmpegContexts).toEqual([]);
    });
});
