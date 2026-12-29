import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { ELECTRON_RUNTIME_CONTRACT } from '../electronRuntimeContract';
import {
    captureLegalPayload,
    publishLegalPayload,
    verifyPackageDigest,
    verifySourceLegal,
} from '../packagedLegalPayload';
import { readPackagedRuntimeProvenance } from '../smokeDesktopPackage';

const roots: string[] = [];
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function fixture(platform: 'win32' | 'linux') {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'legal-payload-test-')));
    roots.push(scratch);
    const root = join(scratch, platform === 'win32' ? 'installed' : 'squashfs-root');
    const source = join(scratch, 'source');
    const legal = join(root, 'resources/legal');
    mkdirSync(legal, { recursive: true });
    mkdirSync(source);
    const sourceBytes = Buffer.from('license\r\nsecond line\r\n');
    const notice = `${platform} chromium notice`;
    writeFileSync(join(source, 'notice.txt'), sourceBytes);
    writeFileSync(join(legal, 'notice.txt'), sourceBytes);
    writeFileSync(join(legal, 'electron-LICENSE.txt'), 'electron');
    writeFileSync(join(legal, 'electron-LICENSES.chromium.html'), notice);
    const ffmpegBytes = 'fixture non-proprietary ffmpeg';
    writeFileSync(join(root, platform === 'win32' ? 'ffmpeg.dll' : 'libffmpeg.so'), ffmpegBytes);
    const contract = {
        ...ELECTRON_RUNTIME_CONTRACT,
        licenseSha256: digest('electron'),
        targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => ({
            ...target,
            noticesSha256: digest(`${target.platform} chromium notice`),
            ffmpegSha256: digest(ffmpegBytes),
        })),
    };
    const target = { platform, arch: 'x64' as const };
    const binary = join(root, platform === 'win32' ? 'Sourdaw.exe' : 'AppRun');
    const provenance = () => readPackagedRuntimeProvenance(binary, target, contract, source);
    return { scratch, root, legal, provenance, notice, sourceBytes, ffmpegBytes };
}

describe('packaged legal payload', () => {
    it('rejects a different copied package digest', () => {
        expect(() => verifyPackageDigest('a'.repeat(64), 'b'.repeat(64))).toThrow('copied package SHA256');
        expect(() => verifyPackageDigest('a'.repeat(64), 'a'.repeat(64))).not.toThrow();
    });
    it.skipIf(
        !(
            (process.platform === 'darwin' && process.arch === 'arm64') ||
            (process.platform === 'linux' && process.arch === 'x64') ||
            (process.platform === 'win32' && process.arch === 'x64')
        )
    )('checks the copied digest before entering the normal install route', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'legal-cli-test-')));
        roots.push(root);
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
        git('init');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.invalid');
        mkdirSync(join(root, 'public/legal'), { recursive: true });
        writeFileSync(join(root, 'public/legal/ELECTRON-SOURCES.json'), JSON.stringify(ELECTRON_RUNTIME_CONTRACT));
        git('add', 'public/legal/ELECTRON-SOURCES.json');
        git('commit', '-m', 'fixture');
        const head = git('rev-parse', 'HEAD');
        let format: 'zip' | 'nsis' | 'appimage' = 'appimage';
        if (process.platform === 'darwin') {
            format = 'zip';
        } else if (process.platform === 'win32') {
            format = 'nsis';
        }
        const extension = { zip: '.zip', nsis: '.exe', appimage: '.AppImage' }[format];
        const name = `synthetic${extension}`;
        const bytes = Buffer.from('synthetic selected package');
        const actual = digest(bytes);
        const expected = digest('independent other package');
        mkdirSync(join(root, 'release/desktop'), { recursive: true });
        writeFileSync(join(root, 'release/desktop', name), bytes);
        const marker = join(root, 'install-admission');
        const preload = join(root, 'trap.mjs');
        writeFileSync(
            preload,
            `import fs from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.realpath;
fs.realpath = async (...args) => {
    if (String(args[0]).endsWith('Sourdaw Harness Tone.clap')) {
        writeFileSync(${JSON.stringify(marker)}, 'reached');
        throw new Error('install admission trap');
    }
    return original(...args);
};
syncBuiltinESMExports();
`
        );
        const script = resolve('scripts/smokeDesktopPackage.ts');
        const run = (sha: string, receipts: string) =>
            spawnSync(
                process.execPath,
                ['--import', pathToFileURL(preload).href, script, format, receipts, '--export-legal', sha],
                { cwd: root, env: { ...process.env, SOURDAW_PACKAGE_HEAD: head }, encoding: 'utf8' }
            );
        const rejectedReceipts = join(root, 'rejected');
        const rejected = run(expected, rejectedReceipts);
        expect(rejected.status).toBe(1);
        expect(rejected.stderr).toContain('copied package SHA256 differs from the selected package');
        expect(JSON.parse(readFileSync(join(rejectedReceipts, `${format}.json`), 'utf8'))).toMatchObject({
            status: 'failed',
            artifact: { name, sha256: actual },
        });
        expect(readdirSync(rejectedReceipts)).toEqual([`${format}.json`]);
        expect(existsSync(marker)).toBe(false);
        const admittedReceipts = join(root, 'admitted');
        const admitted = run(actual, admittedReceipts);
        expect(admitted.status).toBe(1);
        expect(admitted.stderr).toContain('install admission trap');
        expect(readFileSync(marker, 'utf8')).toBe('reached');
        expect(readdirSync(admittedReceipts)).toEqual([`${format}.json`]);
    });
    it.each(['win32', 'linux'] as const)('retains exact %s legal bytes but excludes FFmpeg', async (platform) => {
        const f = fixture(platform);
        const { files } = await f.provenance();
        const payload = await captureLegalPayload(f.scratch, f.root, f.root, 'resources/legal', files);
        expect(Buffer.from(payload.find((entry) => entry.path.endsWith('notice.txt'))!.data, 'base64')).toEqual(
            f.sourceBytes
        );
        expect(
            Buffer.from(payload.find((entry) => entry.path.endsWith('chromium.html'))!.data, 'base64').toString()
        ).toBe(f.notice);
        expect(payload).toHaveLength(3);
        expect(payload.every((entry) => !entry.path.includes('ffmpeg'))).toBe(true);
    });
    it.each(['win32', 'linux'] as const)(
        'rejects %s libffmpeg that differs from the pinned non-proprietary digest',
        async (platform) => {
            const f = fixture(platform);
            writeFileSync(
                join(f.root, platform === 'win32' ? 'ffmpeg.dll' : 'libffmpeg.so'),
                'stock Electron libffmpeg with proprietary decoders'
            );
            await expect(f.provenance()).rejects.toThrow('does not match the pinned Electron non-proprietary FFmpeg');
        }
    );
    it('rejects an unrelated root even with identical legal content', async () => {
        const f = fixture('linux');
        const { files } = await f.provenance();
        const unrelated = fixture('linux');
        const otherProvenance = await unrelated.provenance();
        expect(otherProvenance.files).toEqual(files);
        const admitted = await captureLegalPayload(f.scratch, f.root, f.root, 'resources/legal', files);
        const other = await captureLegalPayload(
            unrelated.scratch,
            unrelated.root,
            unrelated.root,
            'resources/legal',
            files
        );
        expect(other).toEqual(admitted);
        await expect(captureLegalPayload(f.scratch, f.root, unrelated.root, 'resources/legal', files)).rejects.toThrow(
            'installed root differs'
        );
    });
    it('rejects a redirected route root even when it contains identical legal files', async () => {
        const f = fixture('linux');
        const { files } = await f.provenance();
        const alias = join(f.scratch, 'alias');
        symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
        await expect(captureLegalPayload(f.scratch, alias, alias, 'resources/legal', files)).rejects.toThrow(
            'installed root must not be redirected'
        );
    });
    it.each(['missing', 'extra', 'changed'] as const)('rejects %s content after provenance', async (change) => {
        const f = fixture('linux');
        const { files } = await f.provenance();
        if (change === 'missing') {
            unlinkSync(join(f.legal, 'notice.txt'));
        }
        if (change === 'extra') {
            writeFileSync(join(f.legal, 'extra'), 'extra');
        }
        if (change === 'changed') {
            writeFileSync(join(f.legal, 'notice.txt'), 'different');
        }
        await expect(captureLegalPayload(f.scratch, f.root, f.root, 'resources/legal', files)).rejects.toThrow();
    });
    it('uses the validated source snapshot after source files change', async () => {
        const f = fixture('linux');
        const original = await f.provenance();
        const snapshot = [{ path: 'notice.txt', sha256: digest(f.sourceBytes) }];
        writeFileSync(join(f.scratch, 'source/notice.txt'), 'changed after execution');
        const contract = {
            ...ELECTRON_RUNTIME_CONTRACT,
            licenseSha256: digest('electron'),
            targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => ({
                ...target,
                noticesSha256: digest(f.notice),
                ffmpegSha256: digest(f.ffmpegBytes),
            })),
        };
        const result = await readPackagedRuntimeProvenance(
            join(f.root, 'AppRun'),
            { platform: 'linux', arch: 'x64' },
            contract,
            join(f.scratch, 'source'),
            snapshot
        );
        expect(result).toEqual(original);
    });
    it('rejects dirty source bytes against the requested commit', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'legal-source-test-')));
        roots.push(root);
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
        git('init');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.invalid');
        mkdirSync(join(root, 'public/legal'), { recursive: true });
        writeFileSync(join(root, 'public/legal/license.txt'), 'committed');
        git('add', 'public/legal/license.txt');
        git('commit', '-m', 'fixture');
        const head = git('rev-parse', 'HEAD');
        const marker = join(root, 'git-config-paths');
        const preload = join(root, 'git-preload.mjs');
        writeFileSync(
            preload,
            `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { appendFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const original = childProcess.execFileSync;
childProcess.execFileSync = (command, args, options) => {
    if (command === 'git') {
        const config = options.env.GIT_CONFIG_GLOBAL;
        const file = statSync(config);
        assert(file.isFile() && file.size === 0, 'Git global config must be a real empty file');
        if (process.platform !== 'win32') assert.equal(statSync(dirname(config)).mode & 0o077, 0, 'Git config directory must be private');
        assert.equal(options.env.GIT_CONFIG_NOSYSTEM, '1');
        assert.equal(options.env.GIT_ATTR_NOSYSTEM, '1');
        assert.equal(options.env.GIT_NO_LAZY_FETCH, '1');
        assert.equal(args[0], '--no-replace-objects');
        appendFileSync(process.env.CONFIG_MARKER, config + '\\n');
    }
    return original(command, args, options);
};
syncBuiltinESMExports();
`
        );
        const module = pathToFileURL(resolve('scripts/packagedLegalPayload.ts')).href;
        const run = (revision = head) =>
            spawnSync(
                process.execPath,
                [
                    '--import',
                    pathToFileURL(preload).href,
                    '--input-type=module',
                    '-e',
                    `import { verifySourceLegal } from ${JSON.stringify(module)}; await verifySourceLegal(${JSON.stringify(revision)}, ${JSON.stringify(root)});`,
                ],
                { env: { ...process.env, CONFIG_MARKER: marker }, encoding: 'utf8' }
            );
        const verified = run();
        expect(verified.status, verified.stderr).toBe(0);
        const paths = readFileSync(marker, 'utf8').trim().split('\n');
        expect(paths.length).toBeGreaterThan(2);
        expect(new Set(paths).size).toBe(1);
        expect(existsSync(paths[0]!)).toBe(false);
        const wrongHead = run('a'.repeat(40));
        expect(wrongHead.status).not.toBe(0);
        expect(wrongHead.stderr).toContain('checkout differs from requested head');
        const wrongHeadPaths = readFileSync(marker, 'utf8').trim().split('\n');
        expect(existsSync(wrongHeadPaths.at(-1)!)).toBe(false);
        expect(await verifySourceLegal(head, root)).toEqual([{ path: 'license.txt', sha256: digest('committed') }]);
        writeFileSync(join(root, 'public/legal/license.txt'), 'dirty');
        const dirty = run();
        expect(dirty.status).not.toBe(0);
        expect(dirty.stderr).toContain('source legal bytes differ');
        const dirtyPaths = readFileSync(marker, 'utf8').trim().split('\n');
        expect(existsSync(dirtyPaths.at(-1)!)).toBe(false);
        await expect(verifySourceLegal(head, root)).rejects.toThrow('source legal bytes differ');
    });
    it('does not overwrite an existing payload', async () => {
        const f = fixture('linux');
        await publishLegalPayload(f.scratch, 'payload.json', { first: true });
        await expect(publishLegalPayload(f.scratch, 'payload.json', { second: true })).rejects.toThrow();
        expect(JSON.parse(readFileSync(join(f.scratch, 'payload.json'), 'utf8'))).toEqual({ first: true });
    });
});
