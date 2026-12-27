import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { hostedWasmSupportedIds, selectWasmPackagesForRebuild } from '../hostedWasmArtifacts.ts';
import { hostedWasmTriggerPaths, wasmFreshnessTriggerPaths } from '../hostedWasmWorkflowContract.ts';
import { wasmArtifacts } from '../wasm-artifacts.ts';
import { formatStaleWasmArtifacts, staleWasmArtifacts } from '../wasmFreshness.ts';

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
    writeFileSync(
        join(root, 'Cargo.toml'),
        [
            '[workspace]',
            'resolver = "2"',
            'members = ["crates/daw-dsp", "crates/daw-io"]',
            '',
            '[workspace.dependencies]',
            'fixture-util = "1.0"',
            'unused-workspace-dep = "1.0"',
            '',
            '[profile.release]',
            'opt-level = 3',
            '',
        ].join('\n')
    );
    const lockEntries = allPackageIds.map((id) => {
        const dependencies = id === 'scoring' ? 'dependencies = ["daw-io", "fixture-util"]\n' : '';
        return `[[package]]\nname = "${id}"\nversion = "0.1.0"\n${dependencies}`;
    });
    lockEntries.push(
        '[[package]]\nname = "daw-io"\nversion = "0.1.0"\n',
        '[[package]]\nname = "fixture-util"\nversion = "1.0.0"\nsource = "registry+https://example.test/index"\nchecksum = "1111"\n',
        '[[package]]\nname = "unrelated"\nversion = "1.0.0"\nsource = "registry+https://example.test/index"\nchecksum = "aaaa"\n'
    );
    writeFileSync(join(root, 'Cargo.lock'), `version = 4\n\n${lockEntries.join('\n')}`);
    for (const spec of wasmArtifacts.packages) {
        const crate = join(root, spec.crateDir);
        mkdirSync(join(crate, 'src'), { recursive: true });
        const dependency =
            spec.id === 'scoring'
                ? '[dependencies]\ndaw-io = { path = "../daw-io" }\nfixture-util = { workspace = true }\n'
                : '';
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
    it('changes every closure when the root release profile changes', () => {
        const { root, base } = createGitFixture();
        const manifestPath = join(root, 'Cargo.toml');
        writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replace('opt-level = 3', 'opt-level = 2'));
        const head = commit(root, 'change release profile');
        const changed = wasmArtifacts.changedWasmCrateClosures(base, head, root);
        expect(changed).toEqual(new Set(allPackageIds));
        expect(selectWasmPackagesForRebuild({ changedPaths: [], closureChanged: changed }, allPackageIds)).toEqual(
            allPackageIds
        );
    });

    it('changes only the package whose used workspace dependency changed', () => {
        const { root, base } = createGitFixture();
        const manifestPath = join(root, 'Cargo.toml');
        writeFileSync(
            manifestPath,
            readFileSync(manifestPath, 'utf8').replace('fixture-util = "1.0"', 'fixture-util = "2.0"')
        );
        const head = commit(root, 'change used workspace dependency');
        const changed = wasmArtifacts.changedWasmCrateClosures(base, head, root);
        expect(changed).toEqual(new Set(['scoring']));
        expect(selectWasmPackagesForRebuild({ changedPaths: [], closureChanged: changed }, allPackageIds)).toEqual([
            'scoring',
        ]);
    });

    it('ignores workspace members, comments and unused workspace dependencies', () => {
        const { root, base } = createGitFixture();
        const manifestPath = join(root, 'Cargo.toml');
        writeFileSync(
            manifestPath,
            readFileSync(manifestPath, 'utf8')
                .replace(
                    'members = ["crates/daw-dsp", "crates/daw-io"]',
                    'members = ["crates/daw-dsp"]\n# root comment'
                )
                .replace('unused-workspace-dep = "1.0"', 'unused-workspace-dep = "2.0"')
        );
        const head = commit(root, 'change workspace bookkeeping');
        expect(wasmArtifacts.changedWasmCrateClosures(base, head, root)).toEqual(new Set());
    });

    it('changes only the closure that resolves a changed Cargo.lock entry', () => {
        const { root, base } = createGitFixture();
        const lockPath = join(root, 'Cargo.lock');
        writeFileSync(
            lockPath,
            readFileSync(lockPath, 'utf8').replace(
                'name = "daw-io"\nversion = "0.1.0"\n',
                'name = "daw-io"\nversion = "0.1.0"\nchecksum = "changed"\n'
            )
        );
        const head = commit(root, 'change resolved lock entry');
        const changed = wasmArtifacts.changedWasmCrateClosures(base, head, root);
        expect(changed).toEqual(new Set(['scoring']));
        expect(selectWasmPackagesForRebuild({ changedPaths: [], closureChanged: changed }, allPackageIds)).toEqual([
            'scoring',
        ]);
    });

    it('ignores an unrelated Cargo.lock entry', () => {
        const { root, base } = createGitFixture();
        const lockPath = join(root, 'Cargo.lock');
        writeFileSync(lockPath, readFileSync(lockPath, 'utf8').replace('checksum = "aaaa"', 'checksum = "bbbb"'));
        const head = commit(root, 'change unrelated lock entry');
        expect(wasmArtifacts.changedWasmCrateClosures(base, head, root)).toEqual(new Set());
    });
});

describe('required validation WASM package selection', () => {
    it('covers every declared package, including the decoder', () => {
        expect([...hostedWasmSupportedIds].sort()).toEqual(allPackageIds.slice().sort());
        expect(
            selectWasmPackagesForRebuild(
                { changedPaths: [], closureChanged: new Set(['daw-wasm-decoder']) },
                allPackageIds
            )
        ).toEqual(['daw-wasm-decoder']);
    });

    it('selects the owner of every declared output path even without a closure change', () => {
        for (const spec of wasmArtifacts.packages) {
            for (const artifact of spec.artifacts) {
                expect(
                    selectWasmPackagesForRebuild(
                        { changedPaths: [artifact], closureChanged: new Set() },
                        allPackageIds
                    ),
                    artifact
                ).toEqual([spec.id]);
            }
        }
    });

    it('selects all local packages for a manifest-only or combined output change', () => {
        expect(
            selectWasmPackagesForRebuild(
                { changedPaths: ['public/wasm/manifest.json'], closureChanged: new Set() },
                allPackageIds
            )
        ).toEqual(allPackageIds);
        expect(
            selectWasmPackagesForRebuild(
                {
                    changedPaths: ['public/wasm/scoring/scoring_bg.wasm', 'public/wasm/manifest.json'],
                    closureChanged: new Set(),
                },
                allPackageIds
            )
        ).toEqual(allPackageIds);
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

    it('takes the validation trigger set from the hosted trigger set plus its check-only inputs', () => {
        const hostedTriggers = hostedWasmTriggerPaths();
        const triggers = wasmFreshnessTriggerPaths();
        for (const path of hostedTriggers) {
            expect(triggers).toContain(path);
        }
        expect(hostedTriggers).toContain('public/wasm/**');
        expect(hostedTriggers).toContain('src/modules/AudioEngine/wasm/**');
        expect(hostedTriggers).toContain('crates/daw-wasm-decoder/**');
        expect(triggers).toContain('scripts/wasmFreshness.ts');
        expect(triggers).toContain('scripts/ensurePinnedRustToolchain.sh');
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
        expect(message).toContain('Ubuntu-hosted build');
        expect(message).toContain('pnpm wasm:manifest');
        expect(message).toContain('pnpm wasm:*');
    });

    it('offers the canonical Ubuntu-hosted route for a decoder rebuild', () => {
        const stale = staleWasmArtifacts({
            selected: ['daw-wasm-decoder'],
            changedPaths: ['public/wasm/daw-wasm-decoder/daw_wasm_decoder_bg.wasm'],
        });
        const message = formatStaleWasmArtifacts(stale, ['daw-wasm-decoder'], 'a'.repeat(40));
        expect(message).toContain('Hosted WASM artifacts workflow');
        expect(message).toContain('all four packages');
        expect(message).toContain('same Ubuntu platform');
        expect(message).toContain('local macOS rebuild alone cannot prove byte freshness');
        expect(message).toContain('pnpm wasm:manifest');
        expect(message).not.toContain('cannot build daw-wasm-decoder');
        expect(message).not.toContain('covers only daw-dsp, proof-chamber and scoring');
    });

    it('runs the pins entrypoint through a symlinked invocation path', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-wasm-freshness-link-'));
        directories.push(directory);
        const link = join(directory, 'wasmFreshness-link.ts');
        symlinkSync(join(wasmArtifacts.repoRoot, 'scripts/wasmFreshness.ts'), link);
        const output = join(directory, 'github-output.txt');
        writeFileSync(output, '');
        execFileSync(process.execPath, [link, 'pins'], {
            env: { ...process.env, GITHUB_OUTPUT: output },
            encoding: 'utf8',
        });
        const text = readFileSync(output, 'utf8');
        expect(text).toContain(`rust-toolchain=${wasmArtifacts.rustToolchainChannel()}`);
        expect(text).toContain(`wasm-pack=${wasmArtifacts.pinnedToolchain.wasmPack}`);
    });

    it('reports no stale artifacts when regeneration changed nothing', () => {
        expect(staleWasmArtifacts({ selected: ['scoring'], changedPaths: [] })).toEqual([]);
    });
});
