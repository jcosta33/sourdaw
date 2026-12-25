#!/usr/bin/env node

/**
 * Build and install the `sourdaw-harness-tone` CLAP test plugin the
 * packaged-app latency harness (#3070) loads through the real plugin
 * scanner and host.
 *
 * The scanner recognises CLAP only as a plain file today (#3469), so this
 * ships a flat `.clap` file rather than a bundle directory. It lands under a
 * dedicated `Sourdaw Harness` subfolder of the platform's per-user CLAP
 * root, keeping the harness plugin visibly separate from a developer's own
 * plugins in that same root.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export function cdylibFileName(platform: NodeJS.Platform): string {
    if (platform === 'darwin') {
        return 'libsourdaw_harness_tone.dylib';
    }
    if (platform === 'win32') {
        return 'sourdaw_harness_tone.dll';
    }
    return 'libsourdaw_harness_tone.so';
}

/** The per-user destination must match `default_plugin_scan_roots` in the native scan policy. */
export function harnessPluginDestination(
    platform: NodeJS.Platform,
    home: string,
    localAppData = process.env.LOCALAPPDATA
): string {
    const fixture = ['Sourdaw Harness', 'Sourdaw Harness Tone.clap'];
    if (platform === 'win32') {
        if (localAppData === undefined || !win32.isAbsolute(localAppData)) {
            throw new Error('The Windows harness plugin needs an absolute LOCALAPPDATA directory');
        }
        return win32.join(localAppData, 'Programs', 'Common', 'CLAP', ...fixture);
    }
    if (platform === 'darwin') {
        return posix.join(home, 'Library', 'Audio', 'Plug-Ins', 'CLAP', ...fixture);
    }
    return posix.join(home, '.clap', ...fixture);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArrayContains(value: unknown, needle: string): boolean {
    return Array.isArray(value) && value.some((item) => item === needle);
}

function fileNameAnySeparator(path: string): string | undefined {
    const parts = path.split(/[/\\]/);
    const name = parts[parts.length - 1];
    return name === undefined || name.length === 0 ? undefined : name;
}

function manifestPathsMatch(actual: string, expected: string, platform: NodeJS.Platform): boolean {
    if (existsSync(actual) && existsSync(expected)) {
        try {
            const actualCanonical = realpathSync.native(actual);
            const expectedCanonical = realpathSync.native(expected);
            return platform === 'win32'
                ? actualCanonical.toLowerCase() === expectedCanonical.toLowerCase()
                : actualCanonical === expectedCanonical;
        } catch {
            // Fall through to lexical resolution when realpath fails.
        }
    }
    if (platform === 'win32') {
        return win32.resolve(actual).toLowerCase() === win32.resolve(expected).toLowerCase();
    }
    return resolve(actual) === resolve(expected);
}

function parseCargoJsonLine(line: string, lineNumber: number): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`cargo JSON line ${lineNumber} is not valid JSON: ${message}`, { cause: error });
    }

    if (!isRecord(parsed)) {
        throw new Error(`cargo JSON line ${lineNumber} is not a JSON object`);
    }
    return parsed;
}

function collectMatchingCdylibFilenames(
    record: Record<string, unknown>,
    expectedFileName: string,
    expectedManifestPath: string | undefined,
    platform: NodeJS.Platform
): string[] {
    const { profile, target, filenames } = record;
    if (!isRecord(profile) || profile.test !== false) {
        return [];
    }
    if (
        !isRecord(target) ||
        !stringArrayContains(target.crate_types, 'cdylib') ||
        !stringArrayContains(target.kind, 'cdylib')
    ) {
        return [];
    }

    if (expectedManifestPath !== undefined) {
        if (typeof record.manifest_path !== 'string') {
            return [];
        }
        if (!manifestPathsMatch(record.manifest_path, expectedManifestPath, platform)) {
            return [];
        }
    } else if (target.name !== 'sourdaw_harness_tone') {
        return [];
    }

    if (!Array.isArray(filenames)) {
        return [];
    }

    const found: string[] = [];
    for (const filename of filenames) {
        if (typeof filename === 'string' && fileNameAnySeparator(filename) === expectedFileName) {
            found.push(filename);
        }
    }
    return found;
}

export function extractHarnessCdylibArtifact(
    stdout: string,
    expectedFileName: string,
    expectedManifestPath?: string,
    platform: NodeJS.Platform = process.platform
): string {
    let buildSucceeded: boolean | undefined;
    const matches: string[] = [];

    const lines = stdout.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
            continue;
        }

        const parsed = parseCargoJsonLine(trimmed, index + 1);
        const { reason } = parsed;
        if (reason === 'build-finished') {
            if (typeof parsed.success !== 'boolean') {
                throw new TypeError(`cargo JSON line ${index + 1} build-finished message is missing boolean 'success'`);
            }
            buildSucceeded = parsed.success;
            continue;
        }

        if (reason === 'compiler-artifact') {
            matches.push(...collectMatchingCdylibFilenames(parsed, expectedFileName, expectedManifestPath, platform));
        }
    }

    if (buildSucceeded === false) {
        throw new Error('cargo reported build-finished with success=false');
    }
    if (buildSucceeded !== true) {
        throw new Error('cargo JSON output did not include a build-finished message');
    }
    const [artifact] = matches;
    if (artifact === undefined) {
        throw new Error(`expected one cdylib artifact named '${expectedFileName}', found none`);
    }
    if (matches.length > 1) {
        throw new Error(
            `expected one cdylib artifact named '${expectedFileName}', found ${matches.length}: ${matches.join(', ')}`
        );
    }
    return artifact;
}

function main(): number {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const build = spawnSync(
        'cargo',
        [
            'build',
            '--release',
            '--lib',
            '--package',
            'sourdaw-harness-tone',
            '--message-format=json-render-diagnostics',
        ],
        {
            cwd: repoRoot,
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
            stdio: ['inherit', 'pipe', 'inherit'],
        }
    );
    if (build.error !== undefined) {
        console.error(`cargo failed to start: ${build.error.message}`);
        return 1;
    }
    if (build.status !== 0) {
        console.error('cargo build --package sourdaw-harness-tone failed');
        return 1;
    }

    let artifact: string;
    try {
        artifact = extractHarnessCdylibArtifact(
            build.stdout,
            cdylibFileName(process.platform),
            join(repoRoot, 'crates', 'sourdaw-harness-tone', 'Cargo.toml')
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`could not resolve the built harness-tone cdylib: ${message}`);
        return 1;
    }

    if (!existsSync(artifact)) {
        console.error(`the cargo build produced no cdylib at ${artifact}`);
        return 1;
    }

    const destination = harnessPluginDestination(process.platform, homedir());
    try {
        mkdirSync(resolve(destination, '..'), { recursive: true });
        copyFileSync(artifact, destination);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`failed to install the harness plugin at ${destination}: ${message}`);
        return 1;
    }
    console.log(`harness plugin installed at ${destination}`);
    return 0;
}

if (import.meta.main) {
    process.exit(main());
}
