import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cdylibFileName, extractHarnessCdylibArtifact, harnessPluginDestination } from '../installHarnessPlugin';

describe('harness plugin install', () => {
    it.skipIf(process.platform === 'win32')('recognizes direct and symlinked Node entry points', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-node-entry-'));
        try {
            const script = join(directory, 'entry.mjs');
            const link = join(directory, 'linked.mjs');
            writeFileSync(script, "console.log(import.meta.main ? 'main' : 'imported');\n");
            symlinkSync(script, link);
            for (const path of [script, link]) {
                const result = spawnSync(process.execPath, [path], { encoding: 'utf8', timeout: 10_000 });
                expect(result.status).toBe(0);
                expect(result.stdout.trim()).toBe('main');
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('should name the cargo cdylib per platform', () => {
        expect(cdylibFileName('darwin')).toBe('libsourdaw_harness_tone.dylib');
        expect(cdylibFileName('linux')).toBe('libsourdaw_harness_tone.so');
        expect(cdylibFileName('win32')).toBe('sourdaw_harness_tone.dll');
    });

    it('should install into the per-user CLAP root the scanner already trusts', () => {
        // Matches `default_plugin_scan_roots` in
        // `crates/sourdaw-native/src/host/plugin_scan_policy.rs`: darwin and
        // linux root under the user's home.
        expect(harnessPluginDestination('darwin', '/Users/musician')).toBe(
            '/Users/musician/Library/Audio/Plug-Ins/CLAP/Sourdaw Harness/Sourdaw Harness Tone.clap'
        );
        expect(harnessPluginDestination('linux', '/home/musician')).toBe(
            '/home/musician/.clap/Sourdaw Harness/Sourdaw Harness Tone.clap'
        );
    });

    it('should install into the per-user Windows root the scanner trusts', () => {
        expect(harnessPluginDestination('win32', 'Z:\\home', 'D:\\local-data')).toBe(
            'D:\\local-data\\Programs\\Common\\CLAP\\Sourdaw Harness\\Sourdaw Harness Tone.clap'
        );
        expect(() => harnessPluginDestination('win32', 'Z:\\home', 'relative')).toThrow('absolute LOCALAPPDATA');
    });

    describe('extractHarnessCdylibArtifact', () => {
        const manifest = '/workspace/crates/sourdaw-harness-tone/Cargo.toml';

        it('resolves the harness cdylib from cargo JSON output with dependency and rlib artifacts', () => {
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: '/workspace/crates/other/Cargo.toml',
                    target: { kind: ['lib'], crate_types: ['lib'], name: 'other' },
                    profile: { test: false },
                    filenames: ['/workspace/target/release/deps/libother.rlib'],
                }),
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: manifest,
                    target: {
                        kind: ['cdylib', 'rlib'],
                        crate_types: ['cdylib', 'rlib'],
                        name: 'sourdaw_harness_tone',
                    },
                    profile: { test: false },
                    filenames: [
                        '/workspace/target/release/deps/libsourdaw_harness_tone.rlib',
                        '/workspace/target/release/deps/libsourdaw_harness_tone.dylib',
                    ],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.dylib', manifest)).toBe(
                '/workspace/target/release/deps/libsourdaw_harness_tone.dylib'
            );
        });

        it('resolves a Windows DLL path with escaped backslashes', () => {
            const winManifest = 'C:\\workspace\\crates\\sourdaw-harness-tone\\Cargo.toml';
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: winManifest,
                    target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                    profile: { test: false },
                    filenames: [
                        'C:\\workspace\\target\\release\\sourdaw_harness_tone.dll.lib',
                        'C:\\workspace\\target\\release\\sourdaw_harness_tone.dll',
                    ],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(extractHarnessCdylibArtifact(stdout, 'sourdaw_harness_tone.dll', winManifest)).toBe(
                'C:\\workspace\\target\\release\\sourdaw_harness_tone.dll'
            );
        });

        it('matches by target name when expectedManifestPath is omitted', () => {
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: manifest,
                    target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                    profile: { test: false },
                    filenames: ['/workspace/target/release/libsourdaw_harness_tone.so'],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.so')).toBe(
                '/workspace/target/release/libsourdaw_harness_tone.so'
            );
        });

        it('rejects a missing cdylib artifact', () => {
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: manifest,
                    target: { kind: ['rlib'], crate_types: ['rlib'], name: 'sourdaw_harness_tone' },
                    profile: { test: false },
                    filenames: ['/workspace/target/release/libsourdaw_harness_tone.rlib'],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(() => extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.so', manifest)).toThrow(
                'found none'
            );
        });

        it('rejects ambiguous multiple cdylib artifacts', () => {
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: manifest,
                    target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                    profile: { test: false },
                    filenames: ['/workspace/target/release/deps/libsourdaw_harness_tone.dylib'],
                }),
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: manifest,
                    target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                    profile: { test: false },
                    filenames: ['/workspace/target/release/libsourdaw_harness_tone.dylib'],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(() => extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.dylib', manifest)).toThrow(
                'found 2'
            );
        });

        it('rejects test-profile artifacts', () => {
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: manifest,
                    target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                    profile: { test: true },
                    filenames: ['/workspace/target/release/deps/libsourdaw_harness_tone.dylib'],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(() => extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.dylib', manifest)).toThrow(
                'found none'
            );
        });

        it('rejects artifacts from another manifest or package', () => {
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: '/workspace/crates/other/Cargo.toml',
                    target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'other_plugin' },
                    profile: { test: false },
                    filenames: ['/workspace/target/release/libsourdaw_harness_tone.dylib'],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(() => extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.dylib', manifest)).toThrow(
                'found none'
            );
            expect(() => extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.dylib')).toThrow('found none');
        });

        it('rejects failed or missing build-finished messages', () => {
            const artifact = JSON.stringify({
                reason: 'compiler-artifact',
                manifest_path: manifest,
                target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                profile: { test: false },
                filenames: ['/workspace/target/release/libsourdaw_harness_tone.dylib'],
            });

            expect(() =>
                extractHarnessCdylibArtifact(
                    `${artifact}\n${JSON.stringify({ reason: 'build-finished', success: false })}`,
                    'libsourdaw_harness_tone.dylib',
                    manifest
                )
            ).toThrow('success=false');

            expect(() => extractHarnessCdylibArtifact(artifact, 'libsourdaw_harness_tone.dylib', manifest)).toThrow(
                'build-finished'
            );
        });

        it('rejects malformed JSON', () => {
            expect(() =>
                extractHarnessCdylibArtifact('{not valid json', 'libsourdaw_harness_tone.dylib', manifest)
            ).toThrow('not valid JSON');
        });

        it('resolves Windows manifest paths differing only by drive-letter and path casing', () => {
            const lowerManifest = 'c:\\workspace\\crates\\sourdaw-harness-tone\\cargo.toml';
            const upperManifest = 'C:\\Workspace\\Crates\\Sourdaw-Harness-Tone\\Cargo.toml';
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: lowerManifest,
                    target: { kind: ['cdylib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                    profile: { test: false },
                    filenames: ['C:\\workspace\\target\\release\\sourdaw_harness_tone.dll'],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(extractHarnessCdylibArtifact(stdout, 'sourdaw_harness_tone.dll', upperManifest, 'win32')).toBe(
                'C:\\workspace\\target\\release\\sourdaw_harness_tone.dll'
            );
        });

        it('rejects crate_types cdylib when target kind is rlib', () => {
            const stdout = [
                JSON.stringify({
                    reason: 'compiler-artifact',
                    manifest_path: manifest,
                    target: { kind: ['rlib'], crate_types: ['cdylib'], name: 'sourdaw_harness_tone' },
                    profile: { test: false },
                    filenames: ['/workspace/target/release/libsourdaw_harness_tone.dylib'],
                }),
                JSON.stringify({ reason: 'build-finished', success: true }),
            ].join('\n');

            expect(() => extractHarnessCdylibArtifact(stdout, 'libsourdaw_harness_tone.dylib', manifest)).toThrow(
                'found none'
            );
        });

        it('rejects non-object JSON lines', () => {
            expect(() => extractHarnessCdylibArtifact('[]', 'libsourdaw_harness_tone.dylib', manifest)).toThrow(
                'not a JSON object'
            );
        });
    });
});
