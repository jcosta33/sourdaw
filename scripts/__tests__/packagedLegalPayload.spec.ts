import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    mkdtempSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    writeFileSync(join(root, platform === 'win32' ? 'ffmpeg.dll' : 'libffmpeg.so'), 'ffmpeg');
    const contract = {
        ...ELECTRON_RUNTIME_CONTRACT,
        licenseSha256: digest('electron'),
        targets: ELECTRON_RUNTIME_CONTRACT.targets.map((target) => ({
            ...target,
            noticesSha256: digest(`${target.platform} chromium notice`),
        })),
    };
    const target = { platform, arch: 'x64' as const };
    const binary = join(root, platform === 'win32' ? 'Sourdaw.exe' : 'AppRun');
    const provenance = () => readPackagedRuntimeProvenance(binary, target, contract, source);
    return { scratch, root, legal, provenance, notice, sourceBytes };
}

describe('packaged legal payload', () => {
    it('rejects a different copied package digest', () => {
        expect(() => verifyPackageDigest('a'.repeat(64), 'b'.repeat(64))).toThrow('copied package SHA256');
        expect(() => verifyPackageDigest('a'.repeat(64), 'a'.repeat(64))).not.toThrow();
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
    it('rejects an unrelated root even with identical legal content', async () => {
        const f = fixture('linux');
        const { files } = await f.provenance();
        await expect(
            captureLegalPayload(f.scratch, join(f.scratch, 'other'), f.root, 'resources/legal', files)
        ).rejects.toThrow('installed root differs');
    });
    it('rejects a redirected route root even when it contains identical legal files', async () => {
        const f = fixture('linux');
        const { files } = await f.provenance();
        const alias = join(f.scratch, 'alias');
        symlinkSync(f.root, alias, 'dir');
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
        expect(await verifySourceLegal(head, root)).toEqual([{ path: 'license.txt', sha256: digest('committed') }]);
        writeFileSync(join(root, 'public/legal/license.txt'), 'dirty');
        await expect(verifySourceLegal(head, root)).rejects.toThrow('source legal bytes differ');
    });
    it('does not overwrite an existing payload', async () => {
        const f = fixture('linux');
        await publishLegalPayload(f.scratch, 'payload.json', { first: true });
        await expect(publishLegalPayload(f.scratch, 'payload.json', { second: true })).rejects.toThrow();
        expect(JSON.parse(readFileSync(join(f.scratch, 'payload.json'), 'utf8'))).toEqual({ first: true });
    });
});
