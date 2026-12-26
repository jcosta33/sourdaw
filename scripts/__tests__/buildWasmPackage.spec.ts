import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { buildArguments, hasPathLeak, run } from '../buildWasmPackage.ts';
import { wasmArtifacts } from '../wasm-artifacts.ts';

describe('WASM package build arguments', () => {
    it.each(wasmArtifacts.packages)('selects the declared output for $id', (spec) => {
        const result = buildArguments(spec.id, '/private/cargo-test', '/private/workspace-test');
        const binary = spec.schemaSources.find((path) => path.endsWith('_bg.wasm'));
        expect(binary).toBeDefined();
        expect(result.binary).toBe(join('/private/workspace-test', binary ?? ''));
        expect(result.args.slice(0, 5)).toEqual([
            'build',
            '--target',
            'web',
            '--out-dir',
            `/private/workspace-test/public/wasm/${spec.id}`,
        ]);
        expect(result.args.includes('--no-typescript')).toBe(!spec.declarations);
        expect(result.args.slice(-3)).toEqual([
            '--',
            '--config',
            'build.rustflags=["--remap-path-prefix=/private/workspace-test=/workspace","--remap-path-prefix=/private/cargo-test=/cargo"]',
        ]);
    });

    it('rejects personal paths and accepts canonical remapped paths', () => {
        for (const path of [
            '/home/person/file',
            '/Users/Some Name/file',
            'C:\\Users\\person\\file',
            'C:/Users/person/file',
        ]) {
            expect(hasPathLeak(Buffer.from(path), [])).toBe(true);
        }
        expect(hasPathLeak(Buffer.from('/cargo/registry/a\0/workspace/a'), ['/private/cargo-test'])).toBe(false);
        expect(hasPathLeak(Buffer.from('/private/cargo-test/registry/a'), ['/private/cargo-test'])).toBe(true);
        expect(hasPathLeak(Buffer.from('/private/cargo-testing/a'), ['/private/cargo-test'])).toBe(false);
    });

    it('remaps nested and symlinked registry roots and recognizes Unicode and Windows paths', () => {
        const dir = mkdtempSync(join(tmpdir(), 'wasm-roots-'));
        try {
            const cargo = join(dir, 'cargo');
            const actual = join(dir, 'régistry');
            mkdirSync(join(cargo, 'registry'), { recursive: true });
            mkdirSync(actual);
            symlinkSync(actual, join(cargo, 'registry', 'src'));
            const result = buildArguments('scoring', cargo, dir);
            expect(result.args.at(-1)).toContain(`--remap-path-prefix=${realpathSync(actual)}=/cargo/registry/src`);
            expect(result.args.at(-1)?.indexOf('=/workspace')).toBeLessThan(
                result.args.at(-1)?.indexOf('=/cargo') ?? -1
            );
            expect(hasPathLeak(Buffer.from(`${actual}/file`), [actual])).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('accepts already canonical source mounts', () => {
        const result = buildArguments('scoring', '/cargo', '/workspace');
        expect(result.roots).not.toContain('/cargo');
        expect(result.roots).not.toContain('/workspace');
        expect(hasPathLeak(Buffer.from('/cargo/registry/file\0/workspace/file'), result.roots)).toBe(false);
    });

    it('propagates build failures and rejects leaking emitted outputs', () => {
        let reads = 0;
        const failure = {
            spawn: () => ({ status: 7 }),
            read: () => {
                reads++;
                return Buffer.alloc(0);
            },
        };
        expect(run('scoring', failure)).toBe(7);
        expect(reads).toBe(0);
        const outputs =
            wasmArtifacts.packages
                .find((spec) => spec.id === 'scoring')
                ?.artifacts.filter((path) => path.startsWith('public/wasm/scoring/')) ?? [];
        const seen: string[] = [];
        const clean = {
            spawn: () => ({ status: 0 }),
            read: (path: string) => {
                seen.push(path);
                return Buffer.from('/cargo/registry/file');
            },
        };
        expect(run('scoring', clean)).toBe(0);
        expect(seen).toEqual(outputs.map((path) => join(wasmArtifacts.repoRoot, path)));
        let index = 0;
        const leak = {
            spawn: () => ({ status: 0 }),
            read: () =>
                Buffer.from(++index === outputs.length ? '/home/Some Name/private/file' : '/cargo/registry/file'),
        };
        expect(() => run('scoring', leak)).toThrow('WASM package scoring contains personal path markers');
    });

    it('refuses effective ambient Rust flags before invoking the builder', () => {
        const spawn = vi.fn(() => ({ status: 0 }));
        vi.stubEnv('CARGO_ENCODED_RUSTFLAGS', 'override');
        try {
            expect(() => run('scoring', { spawn, read: () => Buffer.alloc(0) })).toThrow('ambient Rust flag overrides');
            expect(spawn).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('routes each package script through its declared wrapper and keeps postprocessing', () => {
        const packageJson = JSON.parse(readFileSync(join(wasmArtifacts.repoRoot, 'package.json'), 'utf8'));
        for (const spec of wasmArtifacts.packages) {
            const command: string = packageJson.scripts[spec.buildScript];
            expect(command).toContain(`node ../../scripts/buildWasmPackage.ts ${spec.id}`);
            expect(command).toContain(`node ../../scripts/markWasmPackageInternal.ts ${spec.id}`);
            expect(command).toContain('rm -f ');
            const generator =
                spec.id === 'daw-wasm-decoder'
                    ? `gen-wasm-manifest.ts --package ${spec.id}`
                    : `gen-${spec.id}-worklet.ts`;
            expect(command).toContain(generator);
        }
    });
});
