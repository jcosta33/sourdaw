import { execFileSync } from 'node:child_process';
import {
    appendFileSync,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readWasmPackageMetadata, validateWasmPackageMetadata } from '../verify-wasm-artifacts';
import { wasmArtifacts } from '../wasm-artifacts';

const fixtureRoots: string[] = [];
const generatedSchema = '0123456789abcdef';
const copiedScripts = [
    'wasm-artifacts.ts',
    'verify-wasm-artifacts.ts',
    'wasmToolchainPins.ts',
    'workspaceManifestFingerprint.ts',
    'strictJson.ts',
] as const;

afterEach(() => {
    for (const root of fixtureRoots.splice(0)) {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
});

function writeManifest(root: string): void {
    const script = join(root, 'scripts', 'writeFixtureManifest.mts');
    writeFileSync(
        script,
        String.raw`import { writeFileSync } from 'node:fs';

import { wasmArtifacts } from './wasm-artifacts.ts';

writeFileSync(wasmArtifacts.manifestPath, JSON.stringify(wasmArtifacts.buildManifest(), null, 2) + '\n');
`
    );
    execFileSync(process.execPath, [script], { cwd: root });
    rmSync(script);
}

function createVerifyFixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-wasm-verify-'));
    fixtureRoots.push(root);
    mkdirSync(join(root, 'scripts'), { recursive: true });
    for (const script of copiedScripts) {
        copyFileSync(join(wasmArtifacts.repoRoot, 'scripts', script), join(root, 'scripts', script));
    }
    writeFileSync(join(root, 'scripts', 'checkProjectLicense.ts'), "export const PROJECT_LICENSE_ID = 'Apache-2.0';\n");
    symlinkSync(join(wasmArtifacts.repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');

    const bindgenVersion = wasmArtifacts.wasmBindgenLockVersion();
    writeFileSync(
        join(root, 'rust-toolchain.toml'),
        `[toolchain]\nchannel = "${wasmArtifacts.rustToolchainChannel()}"\n`
    );
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nresolver = "2"\n');
    writeFileSync(
        join(root, 'Cargo.lock'),
        `version = 4\n\n[[package]]\nname = "wasm-bindgen"\nversion = "${bindgenVersion}"\n`
    );

    for (const spec of wasmArtifacts.packages) {
        const crateRoot = join(root, spec.crateDir);
        mkdirSync(join(crateRoot, 'src'), { recursive: true });
        writeFileSync(
            join(crateRoot, 'Cargo.toml'),
            `[package]\nname = "${spec.id}"\nversion = "0.1.0"\n\n[dependencies]\nwasm-bindgen = "=${bindgenVersion}"\n`
        );
        writeFileSync(join(crateRoot, 'src', 'lib.rs'), 'pub fn fixture() {}\n');
        for (const artifact of spec.artifacts) {
            const path = join(root, artifact);
            mkdirSync(dirname(path), { recursive: true });
            if (artifact.endsWith('/package.json')) {
                writeFileSync(path, `${JSON.stringify({ name: spec.id, private: true, license: 'Apache-2.0' })}\n`);
            } else if (artifact.endsWith('.js') || artifact.endsWith('.wasm')) {
                writeFileSync(path, `// generated\n__wbindgen_throw_${generatedSchema}\n`);
            } else {
                writeFileSync(path, '/* tslint:disable */\nexport function fixture(): void;\n');
            }
        }
    }
    writeManifest(root);
    return root;
}

function verify(
    root: string,
    script = join(root, 'scripts', 'verify-wasm-artifacts.ts')
): { status: number | null; stdout: string; stderr: string } {
    try {
        const stdout = execFileSync(process.execPath, [script], {
            cwd: root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { status: 0, stdout, stderr: '' };
    } catch (error) {
        const failure = error as { status?: number | null; stdout?: string; stderr?: string };
        return { status: failure.status ?? null, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
    }
}

describe('WASM integrity after a pure crate-source edit', () => {
    it('leaves wasm:verify green with the manifest and declarations unchanged', () => {
        const root = createVerifyFixture();
        expect(verify(root).status).toBe(0);
        const manifestBefore = readFileSync(join(root, 'public/wasm/manifest.json'), 'utf8');
        const declarationsBefore = Object.fromEntries(
            wasmArtifacts.packages.flatMap((spec) => {
                if (spec.declarations === undefined) {
                    return [];
                }
                const declarations = spec.declarations;
                return [declarations.public, declarations.publicBg, declarations.src].map(
                    (path) => [path, readFileSync(join(root, path), 'utf8')] as const
                );
            })
        );

        appendFileSync(join(root, 'crates/scoring/src/lib.rs'), '\n// pure source comment edit\n');

        const result = verify(root);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('4 packages intact');
        expect(readFileSync(join(root, 'public/wasm/manifest.json'), 'utf8')).toBe(manifestBefore);
        expect(
            Object.fromEntries(
                Object.keys(declarationsBefore).map((path) => [path, readFileSync(join(root, path), 'utf8')])
            )
        ).toEqual(declarationsBefore);
    }, 60_000);

    it('still fails an artifact digest mismatch', () => {
        const root = createVerifyFixture();
        appendFileSync(join(root, 'public/wasm/scoring/scoring.js'), '\n// tampered\n');

        const result = verify(root);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('artifact drift');
    }, 60_000);

    it('runs verification through a symlinked invocation path', () => {
        const root = createVerifyFixture();
        const link = join(root, 'scripts', 'verify-wasm-artifacts-link.ts');
        symlinkSync(join(root, 'scripts', 'verify-wasm-artifacts.ts'), link);

        const result = verify(root, link);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('4 packages intact');
    }, 60_000);

    it('still fails a wasm-bindgen schema mismatch', () => {
        const root = createVerifyFixture();
        const manifestPath = join(root, 'public/wasm/manifest.json');
        const manifestText = readFileSync(manifestPath, 'utf8');
        const tampered = manifestText.replaceAll(/"schemaHash": "[0-9a-f]{16}"/gu, '"schemaHash": "0000000000000000"');
        expect(tampered).not.toBe(manifestText);
        writeFileSync(manifestPath, tampered);

        const result = verify(root);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('glue/binary drift');
    }, 60_000);
});

describe('generated declarations and the committed manifest', () => {
    it('keeps every worklet declaration mirror byte-identical to wasm-pack output and unstamped', () => {
        for (const spec of wasmArtifacts.packages) {
            if (!spec.declarations) {
                continue;
            }
            const publicText = readFileSync(wasmArtifacts.absolute(spec.declarations.public), 'utf8');
            expect(readFileSync(wasmArtifacts.absolute(spec.declarations.src), 'utf8')).toBe(publicText);
            for (const path of [spec.declarations.public, spec.declarations.publicBg, spec.declarations.src]) {
                expect(readFileSync(wasmArtifacts.absolute(path), 'utf8')).not.toContain('@wasm-bindgen-dts');
            }
        }
    });

    it('reproduces the committed manifest from current artifacts and toolchain pins', () => {
        const manifest = wasmArtifacts.buildManifest();
        expect(manifest).toEqual(wasmArtifacts.readManifest());
        for (const entry of Object.values(manifest.packages)) {
            expect(Object.keys(entry).sort()).toEqual(['artifacts', 'crate', 'schemaHash']);
        }
    });
});

describe('WASM package metadata', () => {
    it('requires private packages with the Apache-2.0 license', () => {
        expect(
            validateWasmPackageMetadata('public/wasm/example/package.json', { private: true, license: 'MIT' })
        ).toEqual(['public/wasm/example/package.json: internal WASM package must set license: Apache-2.0']);
    });

    it('rejects duplicate package metadata keys', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-wasm-package-metadata-'));
        fixtureRoots.push(root);
        const path = join(root, 'package.json');
        writeFileSync(path, '{"private":false,"private":true,"license":"Apache-2.0"}\n');
        expect(() => readWasmPackageMetadata(path)).toThrow(`${path}: duplicate key`);
    });
});

describe('package build scripts', () => {
    it('names a script that actually exists, since every drift message tells the reader to run it', () => {
        const raw = readFileSync(join(wasmArtifacts.repoRoot, 'package.json'), 'utf8');
        const parsed: unknown = JSON.parse(raw);
        const scripts =
            typeof parsed === 'object' && parsed !== null ? (Reflect.get(parsed, 'scripts') as unknown) : undefined;
        const available =
            typeof scripts === 'object' && scripts !== null ? Object.keys(scripts) : ([] as readonly string[]);

        for (const spec of wasmArtifacts.packages) {
            expect(available).toContain(spec.buildScript);
        }
    });
});
