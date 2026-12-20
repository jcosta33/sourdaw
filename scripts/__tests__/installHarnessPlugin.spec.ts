import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cdylibFileName, harnessPluginDestination } from '../installHarnessPlugin';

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
});
