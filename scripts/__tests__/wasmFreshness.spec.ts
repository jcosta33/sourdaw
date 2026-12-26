import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { hostedWasmTriggerPaths, wasmFreshnessTriggerPaths } from '../hostedWasmWorkflowContract.ts';
import { selectWasmPackagesForRebuild } from '../hostedWasmArtifacts.ts';
import { formatStaleWasmArtifacts, staleWasmArtifacts } from '../wasmFreshness.ts';
import { wasmArtifacts } from '../wasm-artifacts.ts';

const directories: string[] = [];
afterEach(() => {
    for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function git(root: string, args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function commit(root: string, message: string): string {
    git(root, ['add', '-A']);
    git(root, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', message]);
    return git(root, ['rev-parse', 'HEAD']);
}

const allPackageIds = wasmArtifacts.packages.map((spec) => spec.id);

function createGitFixture(): { root: string; base: string } {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-wasm-freshness-'));
    directories.push(root);
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nresolver = "2"\n');
    const lockEntries = allPackageIds.map((id) => {
        const dependencies = id === 'scoring' ? 'dependencies = ["daw-io"]\n' : '';
        return `[[package]]\nname = "${id}"\nversion = "0.1.0"\n${dependencies}`;
    });
    lockEntries.push('[[package]]\nname = "daw-io"\nversion = "0.1.0"\n');
    writeFileSync(join(root, 'Cargo.lock'), `version = 4\n\n${lockEntries.join('\n')}`);
    for (const spec of wasmArtifacts.packages) {
        const crate = join(root, spec.crateDir);
        mkdirSync(join(crate, 'src'), { recursive: true });
        const dependency = spec.id === 'scoring' ? '[dependencies]\ndaw-io = { path = "../daw-io" }\n' : '';
        writeFileSync(join(crate, 'Cargo.toml'), `[package]\nname = "${spec.id}"\nversion = "0.1.0"\n${dependency}`);
        writeFileSync(join(crate, 'src', 'lib.rs'), `pub fn ${spec.id.replaceAll('-', '_')}() {}\n`);
    }
    mkdirSync(join(root, 'crates/daw-io/src'), { recursive: true });
    writeFileSync(join(root, 'crates/daw-io/Cargo.toml'), '[package]\nname = "daw-io"\nversion = "0.1.0"\n');
    writeFileSync(join(root, 'crates/daw-io/src/lib.rs'), 'pub fn shared() {}\n');
    git(root, ['init', '--quiet']);
    const base = commit(root, 'fixture baseline');
    return { root, base };
}

describe('WASM closure changes from Git', () => {
    it('selects exactly the package whose transitive path dependency source changed', () => {
        const { root, base } = createGitFixture();
        writeFileSync(join(root, 'crates/daw-io/src/lib.rs'), 'pub fn shared() {}\n// transitive dependency change\n');
        const head = commit(root, 'change transitive dependency');
        expect(wasmArtifacts.changedWasmCrateClosures(base, head, root)).toEqual(new Set(['scoring']));
    });

    it('keeps an unrelated file change out of every closure', () => {
        const { root, base } = createGitFixture();
        writeFileSync(join(root, 'README.md'), 'unrelated\n');
        const head = commit(root, 'change unrelated file');
        expect(wasmArtifacts.changedWasmCrateClosures(base, head, root)).toEqual(new Set());
    });

    it('changes when a package closure crate source changes', () => {
        const { root, base } = createGitFixture();
        writeFileSync(join(root, 'crates/daw-dsp/src/lib.rs'), 'pub fn changed() {}\n');
        const head = commit(root, 'change daw dsp source');
        expect(wasmArtifacts.changedWasmCrateClosures(base, head, root)).toEqual(new Set(['daw-dsp']));
    });
});

describe('required validation WASM package selection', () => {
    it('covers all four packages, including the decoder the hosted workflow cannot build', () => {
        expect(
            selectWasmPackagesForRebuild(
                { changedPaths: [], closureChanged: new Set(['daw-wasm-decoder']) },
                allPackageIds
            )
        ).toEqual(['daw-wasm-decoder']);
    });

    it('selects exactly the changed package closure and honors shared inputs', () => {
        expect(
            selectWasmPackagesForRebuild(
                { changedPaths: [], closureChanged: new Set(['proof-chamber', 'daw-dsp']) },
                allPackageIds
            )
        ).toEqual(['daw-dsp', 'proof-chamber']);
        expect(
            selectWasmPackagesForRebuild(
                { changedPaths: ['rust-toolchain.toml'], closureChanged: new Set() },
                allPackageIds
            )
        ).toEqual(allPackageIds);
        expect(
            selectWasmPackagesForRebuild(
                { changedPaths: ['scripts/gen-scoring-worklet.ts'], closureChanged: new Set() },
                allPackageIds
            )
        ).toEqual(['scoring']);
    });

    it('takes the validation trigger set from the hosted trigger set plus the check script', () => {
        const triggers = wasmFreshnessTriggerPaths();
        for (const path of hostedWasmTriggerPaths()) {
            expect(triggers).toContain(path);
        }
        expect(triggers).toContain('scripts/wasmFreshness.ts');
        expect(triggers).not.toContain('.github/workflows/validation.yml');
    });
});

describe('WASM rebuild comparison', () => {
    it('attributes regenerated artifact changes to their package and reports shared files', () => {
        const stale = staleWasmArtifacts({
            selected: ['scoring'],
            changedPaths: [
                'public/wasm/manifest.json',
                'public/wasm/scoring/scoring.js',
                'public/wasm/scoring/scoring.d.ts',
                'src/modules/AudioEngine/wasm/scoring.d.ts',
                'surprise.txt',
            ],
        });
        expect(stale).toEqual([
            { packageId: null, path: 'public/wasm/manifest.json' },
            { packageId: 'scoring', path: 'public/wasm/scoring/scoring.d.ts' },
            { packageId: 'scoring', path: 'public/wasm/scoring/scoring.js' },
            { packageId: 'scoring', path: 'src/modules/AudioEngine/wasm/scoring.d.ts' },
            { packageId: null, path: 'surprise.txt' },
        ]);
    });

    it('fails with the stale paths, package, and both sanctioned rebuild routes', () => {
        const stale = staleWasmArtifacts({
            selected: ['scoring'],
            changedPaths: ['public/wasm/scoring/scoring.js', 'public/wasm/manifest.json'],
        });
        const message = formatStaleWasmArtifacts(stale, ['scoring'], 'a'.repeat(40));
        expect(message).toContain('scoring: public/wasm/scoring/scoring.js');
        expect(message).toContain('public/wasm/manifest.json');
        expect(message).toContain('Hosted WASM artifacts workflow');
        expect(message).toContain('pnpm wasm:manifest');
        expect(message).toContain('pnpm wasm:*');
    });

    it('reports no stale artifacts when regeneration changed nothing', () => {
        expect(staleWasmArtifacts({ selected: ['scoring'], changedPaths: [] })).toEqual([]);
    });
});
