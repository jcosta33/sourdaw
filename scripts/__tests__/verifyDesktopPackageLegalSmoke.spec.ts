// @vitest-environment node
import { createHash } from 'node:crypto';

import { expect, it } from 'vitest';

import { validateLegalSmoke } from '../verifyDesktopPackageLegalSmoke.ts';

it('binds the complete exported census and decoded bytes to the observed package', () => {
    const head = 'a'.repeat(40);
    const sha256 = 'b'.repeat(64);
    const bytes = Buffer.from('notice');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const artifact = { name: 'Sourdaw.AppImage', sha256 };
    const file = { path: 'resources/legal/LICENSE', sha256: digest, data: bytes.toString('base64') };
    const receipt = {
        status: 'passed',
        head,
        format: 'appimage',
        platform: 'linux',
        arch: 'x64',
        artifact,
        runtimeProvenance: {
            files: [
                { path: file.path, sha256: digest },
                { path: 'libffmpeg.so', sha256 },
            ],
        },
    };
    const payload = { version: 1, head, format: 'appimage', platform: 'linux', arch: 'x64', artifact, files: [file] };
    const verify = (value: unknown, observed: unknown = receipt) =>
        validateLegalSmoke(observed, value, 'appimage', head, artifact.name, sha256);
    expect(verify(payload).legalFiles).toBe(1);
    expect(() => verify({ ...payload, files: [] })).toThrow('missing legal file');
    expect(() => verify({ ...payload, head: 'c'.repeat(40) })).toThrow('export identity mismatch');
    expect(() => verify({ ...payload, files: [{ ...file, data: Buffer.from('changed').toString('base64') }] })).toThrow(
        'invalid legal bytes'
    );
    expect(() => verify(payload, { ...receipt, artifact: { ...artifact, sha256: 'c'.repeat(64) } })).toThrow(
        'smoke package identity mismatch'
    );
});

it('passes the original package hash to a producer and retains only compact receipts', async () => {
    const { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { basename, dirname, join, resolve } = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const root = await realpath(await mkdtemp(join(tmpdir(), 'legal-smoke-test-')));
    try {
        await mkdir(join(root, 'release/desktop'), { recursive: true });
        await writeFile(join(root, 'release/desktop/package.AppImage'), 'original package');
        await writeFile(join(root, 'release/desktop/package.zip'), 'zip package');
        await mkdir(join(root, 'scripts'));
        const producer = join(root, 'scripts/smokeDesktopPackage.ts');
        await writeFile(
            producer,
            `
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const [format, scratch, mode, sha256] = process.argv.slice(2);
await writeFile('observed.json', JSON.stringify({ format, scratch, mode, sha256 }));
const head = process.env.SOURDAW_PACKAGE_HEAD;
const artifact = { name: format === 'zip' ? 'package.zip' : 'package.AppImage', sha256 };
const bytes = Buffer.from('notice');
const digest = createHash('sha256').update(bytes).digest('hex');
const file = { path: format === 'zip' ? 'Contents/Resources/legal/LICENSE' : 'resources/legal/LICENSE', sha256: digest, data: bytes.toString('base64') };
const identity = { head, format, platform: format === 'zip' ? 'darwin' : 'linux', arch: format === 'zip' ? 'arm64' : 'x64', artifact };
await writeFile(join(scratch, format + '.json'), JSON.stringify({ ...identity, status: 'passed', runtimeProvenance: { files: [{ path: file.path, sha256: file.sha256 }] } }));
await writeFile(join(scratch, 'legal-' + format + '-' + sha256 + '.json'), JSON.stringify({ version: 1, ...identity, files: [file] }));
if (process.env.FAIL_PRODUCER) process.exit(1);
`
        );
        const module = resolve('scripts/verifyDesktopPackageLegalSmoke.ts');
        const run = (fail: boolean) => {
            const env: NodeJS.ProcessEnv = { ...process.env, SOURDAW_PACKAGE_HEAD: 'a'.repeat(40) };
            if (fail) {
                env.FAIL_PRODUCER = '1';
            }
            return spawnSync(process.execPath, [module, 'appimage', fail ? 'failed-receipts' : 'receipts'], {
                cwd: root,
                env,
                encoding: 'utf8',
            });
        };
        expect(run(false).status).toBe(0);
        const observed = JSON.parse(await readFile(join(root, 'observed.json'), 'utf8'));
        expect(observed.mode).toBe('--export-legal');
        expect(observed.sha256).toBe(createHash('sha256').update('original package').digest('hex'));
        expect(dirname(observed.scratch)).toBe(root);
        expect(await readdir(join(root, 'receipts'))).toEqual(['appimage-legal.json']);
        expect(await readdir(root)).not.toContain(basename(observed.scratch));
        const evidence = await readFile(join(root, 'receipts/appimage-legal.json'), 'utf8');
        expect(evidence).not.toContain(Buffer.from('notice').toString('base64'));
        const zip = spawnSync(process.execPath, [module, 'zip', 'zip-receipts'], {
            cwd: root,
            env: { ...process.env, SOURDAW_PACKAGE_HEAD: 'a'.repeat(40) },
            encoding: 'utf8',
        });
        expect(zip.status).toBe(0);
        expect((await readdir(join(root, 'zip-receipts'))).sort()).toEqual(['zip-legal.json', 'zip.json']);
        expect(run(true).status).not.toBe(0);
        expect(await readdir(join(root, 'failed-receipts'))).toEqual([]);
        expect((await readdir(root)).filter((name) => name.includes('-legal-'))).toEqual([]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
