// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'vite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { packagedDecoderAssets } from '../packagedDecoderAssets.ts';
import { buildSharedE2e, prepareSharedE2e } from '../sharedE2eBuild.ts';

const roots: string[] = [];
const sha = 'a'.repeat(40);
function fixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'shared-e2e-'));
    roots.push(root);
    mkdirSync(join(root, 'public', 'assets'), { recursive: true });
    cpSync(resolve('public/wasm/daw-wasm-decoder'), join(root, 'public/wasm/daw-wasm-decoder'), { recursive: true });
    mkdirSync(join(root, 'dist', 'assets'), { recursive: true });
    writeFileSync(join(root, 'public', 'static.txt'), 'static');
    writeFileSync(join(root, 'public', 'assets', 'collision.js'), 'public');
    writeFileSync(join(root, 'dist', 'assets', 'collision.js'), 'generated');
    writeFileSync(join(root, 'dist', 'index.html'), 'generated index');
    return root;
}
afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function foreignOwnerEnvironment(): NodeJS.ProcessEnv {
    const configRoot = mkdtempSync(join(tmpdir(), 'shared-e2e-git-config-'));
    roots.push(configRoot);
    const globalConfig = join(configRoot, 'gitconfig');
    writeFileSync(globalConfig, '');
    return {
        ...process.env,
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: globalConfig,
    };
}

function checkedOutSha(env: NodeJS.ProcessEnv): string {
    const result = spawnSync('git', ['-c', `safe.directory=${process.cwd()}`, 'rev-parse', 'HEAD'], {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
}

describe('shared e2e build', () => {
    it('builds the slim artifact with the real decoder plugin and restores the verified pair', async () => {
        const root = fixture();
        writeFileSync(join(root, 'index.html'), '<html><body>shared fixture</body></html>');
        await buildSharedE2e(root, sha, (config) =>
            build({ ...config, configFile: false, plugins: [packagedDecoderAssets()], logLevel: 'silent' })
        );
        const directory = join(root, 'dist/wasm/daw-wasm-decoder');
        expect(existsSync(directory)).toBe(false);
        await prepareSharedE2e(root, sha);
        for (const name of ['daw_wasm_decoder.js', 'daw_wasm_decoder_bg.wasm']) {
            expect(readFileSync(join(directory, name))).toEqual(
                readFileSync(join(root, 'public/wasm/daw-wasm-decoder', name))
            );
        }
    });

    it('builds in e2e mode without public copy before writing identity', async () => {
        const root = fixture();
        const build = vi.fn(async () => {
            expect(() => readFileSync(join(root, 'dist', 'shared-e2e-manifest.json'))).toThrow();
        });
        await buildSharedE2e(root, sha, build);
        expect(build).toHaveBeenCalledWith({ root, mode: 'e2e', build: { copyPublicDir: false } });
        expect(JSON.parse(readFileSync(join(root, 'dist', 'shared-e2e-manifest.json'), 'utf8'))).toEqual({
            sha,
            mode: 'e2e',
        });
    });

    for (const name of ['daw_wasm_decoder.js', 'daw_wasm_decoder_bg.wasm']) {
        it(`rejects a missing worker decoder asset ${name}`, async () => {
            const root = fixture();
            rmSync(join(root, 'public/wasm/daw-wasm-decoder', name));
            await buildSharedE2e(root, sha, async () => {});
            await expect(prepareSharedE2e(root, sha)).rejects.toThrow(name);
        });

        it(`rejects a corrupt existing worker decoder asset ${name} without replacing it`, async () => {
            const root = fixture();
            const output = join(root, 'dist/wasm/daw-wasm-decoder', name);
            mkdirSync(join(root, 'dist/wasm/daw-wasm-decoder'), { recursive: true });
            const bytes = readFileSync(join(root, 'public/wasm/daw-wasm-decoder', name));
            const lastByteOffset = bytes.length - 1;
            bytes.writeUInt8(bytes.readUInt8(lastByteOffset) ^ 1, lastByteOffset);
            writeFileSync(output, bytes);
            await buildSharedE2e(root, sha, async () => {});
            await expect(prepareSharedE2e(root, sha)).rejects.toThrow(
                `Packaged decoder asset differs from manifest for public/wasm/daw-wasm-decoder/${name}`
            );
            expect(readFileSync(output)).toEqual(bytes);
        });
    }

    it('restores public assets while generated output wins collisions', async () => {
        const root = fixture();
        await buildSharedE2e(root, sha, async () => {});
        await prepareSharedE2e(root, sha);
        expect(readFileSync(join(root, 'dist', 'static.txt'), 'utf8')).toBe('static');
        expect(readFileSync(join(root, 'dist', 'assets', 'collision.js'), 'utf8')).toBe('generated');
        expect(readFileSync(join(root, 'dist', 'index.html'), 'utf8')).toBe('generated index');
    });

    it.each(['missing', 'malformed', 'wrong sha', 'wrong mode', 'missing index'])(
        'rejects %s before copying',
        async (failure) => {
            const root = fixture();
            const manifest = join(root, 'dist', 'shared-e2e-manifest.json');
            if (failure !== 'missing') {
                let contents = '{';
                if (failure !== 'malformed') {
                    contents = JSON.stringify({
                        sha: failure === 'wrong sha' ? 'b'.repeat(40) : sha,
                        mode: failure === 'wrong mode' ? 'production' : 'e2e',
                    });
                }
                writeFileSync(manifest, contents);
            }
            if (failure === 'missing index') {
                rmSync(join(root, 'dist', 'index.html'));
            }
            await expect(prepareSharedE2e(root, sha)).rejects.toThrow();
            expect(() => readFileSync(join(root, 'dist', 'static.txt'))).toThrow();
        }
    );

    it('dispatches an invalid CLI mode after admitting the matching checked-out SHA without touching dist', () => {
        const env = foreignOwnerEnvironment();
        const sha = checkedOutSha(env);
        const result = spawnSync(process.execPath, ['scripts/sharedE2eBuild.ts', 'invalid'], {
            cwd: process.cwd(),
            env: { ...env, GITHUB_SHA: sha },
            encoding: 'utf8',
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('Expected build or prepare');
    });

    it('rejects a mismatched GITHUB_SHA in a foreign-owned checkout before preparing', () => {
        const env = foreignOwnerEnvironment();
        const sha = checkedOutSha(env);
        const mismatch = sha === '0'.repeat(40) ? '1'.repeat(40) : '0'.repeat(40);
        const result = spawnSync(process.execPath, ['scripts/sharedE2eBuild.ts', 'prepare'], {
            cwd: process.cwd(),
            env: { ...env, GITHUB_SHA: mismatch },
            encoding: 'utf8',
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('GITHUB_SHA must match the checked-out integration commit');
    });

    it('refuses a symlink in the destination instead of writing through it', async () => {
        const root = fixture();
        const outside = mkdtempSync(join(tmpdir(), 'shared-e2e-outside-'));
        roots.push(outside);
        symlinkSync(outside, join(root, 'dist', 'static-link'));
        mkdirSync(join(root, 'public', 'static-link'));
        writeFileSync(join(root, 'public', 'static-link', 'escape.txt'), 'no');
        await buildSharedE2e(root, sha, async () => {});
        await expect(prepareSharedE2e(root, sha)).rejects.toThrow();
        expect(() => readFileSync(join(outside, 'escape.txt'))).toThrow();
    });
});
