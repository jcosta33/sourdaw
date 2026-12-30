#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDocument } from 'yaml';

import { ELECTRON_RUNTIME_CONTRACT, type ElectronRuntimeContract } from './electronRuntimeContract.ts';
import { afterExtract } from './flipElectronFuses.ts';
import { parsePnpmLock } from './pnpmLock.ts';

type ElectronManifest = ElectronRuntimeContract;

function sha256(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readJson<Value>(path: string): Value {
    return JSON.parse(readFileSync(path, 'utf8')) as Value;
}

function sameValue(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function lockedElectronVersion(locked: string | undefined, version: string): boolean {
    // pnpm appends `(peer@version)` when a transitive peer is present. The tarball
    // identity stays `electron@<version>`.
    return locked === version || (locked?.startsWith(`${version}(`) === true && locked.endsWith(')'));
}

function lockHasExactElectron(lock: string, contract: ElectronRuntimeContract): boolean {
    try {
        const parsed = parsePnpmLock(lock).application;
        const dependency = parsed.importers?.['.']?.devDependencies?.electron;
        const resolution = parsed.packages?.[`electron@${contract.version}`]?.resolution;
        return (
            dependency?.specifier === contract.specifier &&
            lockedElectronVersion(dependency?.version, contract.version) &&
            resolution?.integrity === contract.integrity
        );
    } catch {
        return false;
    }
}

function hasMarkers(value: string, markers: readonly string[]): boolean {
    return markers.every((marker) => value.includes(marker));
}

type DepsToken = { text: string; column: number; end: number };

// DEPS is Python data, not trusted code. Tokenize strings and comments so text inside
// either cannot masquerade as a dictionary entry or an assignment.
function depsTokens(source: string): DepsToken[] | undefined {
    const tokens: DepsToken[] = [];
    let index = 0;
    let column = 0;
    while (index < source.length) {
        const char = source[index];
        if (char === '\n') {
            column = 0;
            index++;
        } else if (char === ' ' || char === '\t' || char === '\r') {
            column++;
            index++;
        } else if (char === '#') {
            while (index < source.length && source[index] !== '\n') {
                index++;
                column++;
            }
        } else if (char === "'" || char === '"') {
            const start = index;
            const startColumn = column;
            const quote = source.slice(index, index + 3) === char.repeat(3) ? char.repeat(3) : char;
            index += quote.length;
            column += quote.length;
            let closed = false;
            while (index < source.length) {
                if (source[index] === '\\') {
                    index += 2;
                    column += 2;
                } else if (source.startsWith(quote, index)) {
                    index += quote.length;
                    column += quote.length;
                    closed = true;
                    break;
                } else if (source[index] === '\n') {
                    if (quote.length === 1) {
                        return undefined;
                    }
                    index++;
                    column = 0;
                } else {
                    index++;
                    column++;
                }
            }
            if (!closed) {
                return undefined;
            }
            tokens.push({ text: source.slice(start, index), column: startColumn, end: index });
        } else {
            const start = index;
            const startColumn = column;
            if (/[A-Za-z_]/u.test(char ?? '')) {
                while (index < source.length && /[A-Za-z_0-9]/u.test(source[index] ?? '')) {
                    index++;
                }
            } else {
                index++;
            }
            column += index - start;
            tokens.push({ text: source.slice(start, index), column: startColumn, end: index });
        }
    }
    return tokens;
}

function hasDepsVars(source: string, expected: Readonly<Record<string, string>>): boolean {
    const tokens = depsTokens(source);
    if (tokens === undefined) {
        return false;
    }
    const assignments = tokens.flatMap((token, index) =>
        token.text === 'vars' && token.column === 0 && tokens[index + 1]?.text === '=' ? [index] : []
    );
    if (assignments.length !== 1) {
        return false;
    }
    const start = assignments[0];
    if (start === undefined || tokens[start + 2]?.text !== '{') {
        return false;
    }
    const found = new Map<string, string[]>();
    const closers: Record<string, string> = { '}': '{', ']': '[', ')': '(' };
    let index = start + 3;
    while (index < tokens.length) {
        const keyToken = tokens[index];
        if (keyToken === undefined) {
            return false;
        }
        if (keyToken.text === '}') {
            if (!/^[ \t]*(?:#.*)?(?:\r?\n|$)/u.test(source.slice(keyToken.end))) {
                return false;
            }
            return Object.entries(expected).every(([key, value]) => {
                const matches = found.get(key);
                return matches?.length === 1 && matches[0] === value;
            });
        }
        // The published maps have simple quoted keys. Refuse computed keys,
        // unpacking, concatenation and escapes rather than guessing their meaning.
        const key = /^(['"])([A-Za-z_0-9.-]+)\1$/u.exec(keyToken.text)?.[2];
        if (key === undefined || tokens[index + 1]?.text !== ':') {
            return false;
        }
        index += 2;
        const valueStart = index;
        const stack: string[] = [];
        while (index < tokens.length) {
            const token = tokens[index]?.text;
            if (token === undefined) {
                return false;
            }
            if (stack.length === 0 && (token === ',' || token === '}')) {
                break;
            }
            if (token === '{' || token === '[' || token === '(') {
                stack.push(token);
            } else if (Object.hasOwn(closers, token) && stack.pop() !== closers[token]) {
                return false;
            }
            index++;
        }
        if (stack.length > 0 || index === valueStart || tokens[index]?.text !== ',') {
            return false;
        }
        if (Object.hasOwn(expected, key)) {
            const literal = /^(['"])([^'"\\\n]*)\1$/u.exec(tokens[valueStart]?.text ?? '');
            const value = index === valueStart + 1 ? literal?.[2] : undefined;
            const values = found.get(key) ?? [];
            values.push(value ?? '');
            found.set(key, values);
        }
        index++;
    }
    return false;
}

export function electronReleaseInventoryContract(contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT) {
    return {
        sources: [
            contract.repository,
            contract.chromium.repository,
            contract.node.repository,
            contract.ffmpeg.repository,
            'package.json',
            'public/legal/ELECTRON-SOURCES.json',
            'release/desktop-runtime-material.json',
        ],
        revisions: [
            `electron ${contract.version} ${contract.revision}`,
            `Chromium ${contract.chromium.version} ${contract.chromium.revision}`,
            `Node ${contract.node.version} ${contract.node.revision}`,
            `FFmpeg ${contract.ffmpeg.revision}`,
            'pnpm-lock.yaml',
            'release-proof:exact-candidate-revision',
        ],
        digests: [
            `npm-integrity:${contract.integrity}`,
            `sha256:${contract.licenseSha256}`,
            'public/legal/ELECTRON-SOURCES.json',
            'release-proof:desktop-mac-arm64-artifact',
        ],
        licenses: [
            'MIT:Electron',
            'LGPL-2.1-or-later:Electron-FFmpeg',
            'bundled-notices:electron-LICENSES.chromium.html',
        ],
    } as const;
}

function readBuilderConfig(value: string): { afterExtract?: unknown; afterPack?: unknown } | undefined {
    const document = parseDocument(value, { uniqueKeys: true });
    if (document.errors.length > 0) {
        return undefined;
    }
    return document.toJS() as { afterExtract?: unknown; afterPack?: unknown };
}

export function validateElectronRuntimeProvenance(
    root: string,
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT
): string[] {
    const errors: string[] = [];
    const manifest = readJson<ElectronManifest>(resolve(root, 'public/legal/ELECTRON-SOURCES.json'));
    const projectPackage = readJson<{ devDependencies?: Record<string, string> }>(resolve(root, 'package.json'));
    const electronPackage = readJson<{ version?: string; license?: string }>(
        resolve(root, 'node_modules/electron/package.json')
    );
    const checksums = readJson<Record<string, string>>(resolve(root, 'node_modules/electron/checksums.json'));
    const lock = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8');
    const notices = readFileSync(resolve(root, 'public/legal/THIRD-PARTY-NOTICES.md'), 'utf8');
    const relinking = readFileSync(resolve(root, 'public/legal/RELINKING.md'), 'utf8');
    const builderConfig = readFileSync(resolve(root, 'electron-builder.yml'), 'utf8');

    if (!sameValue(manifest, contract)) {
        errors.push('Electron source manifest drifted');
    }
    if (projectPackage.devDependencies?.electron !== contract.specifier) {
        errors.push('Electron dependency specifier drifted');
    }
    if (!lockHasExactElectron(lock, contract)) {
        errors.push('Electron lock resolution drifted');
    }
    if (electronPackage.version !== contract.version || electronPackage.license !== contract.license) {
        errors.push('installed Electron identity drifted');
    }

    const packageLicense = resolve(root, 'node_modules/electron/LICENSE');
    if (!existsSync(packageLicense) || sha256(packageLicense) !== contract.licenseSha256) {
        errors.push('Electron package license drifted');
    }
    for (const target of contract.targets) {
        if (checksums[target.archive] !== target.sha256) {
            errors.push(`${target.archive}: Electron release checksum drifted`);
        }
        if (checksums[target.ffmpegArchive] !== target.ffmpegArchiveSha256) {
            errors.push(`${target.ffmpegArchive}: Electron release checksum drifted`);
        }
    }

    const noticeMarkers = [
        contract.version,
        contract.license,
        contract.revision,
        contract.chromium.version,
        contract.chromium.revision,
        contract.node.version,
        contract.node.revision,
        contract.ffmpeg.revision,
        contract.ffmpeg.license,
        'electron-LICENSE.txt',
        'electron-LICENSES.chromium.html',
        'ELECTRON-SOURCES.json',
    ];
    if (!hasMarkers(notices, noticeMarkers)) {
        errors.push('Electron user notices drifted');
    }
    if (
        !hasMarkers(relinking, [
            contract.ffmpeg.revision,
            'libffmpeg.dylib',
            'libffmpeg.so',
            'ffmpeg.dll',
            'Desktop releases must also include',
            'required to rebuild the shipped Electron FFmpeg library',
        ])
    ) {
        errors.push('Electron FFmpeg relinking directions drifted');
    }
    const parsedBuilderConfig = readBuilderConfig(builderConfig);
    if (parsedBuilderConfig?.afterExtract !== './scripts/flipElectronFuses.ts') {
        errors.push('Electron legal-file packaging hook drifted');
    }
    if (parsedBuilderConfig?.afterPack !== './scripts/flipElectronFuses.ts') {
        errors.push('Electron final-package verification hook drifted');
    }
    if (typeof afterExtract !== 'function') {
        errors.push('Electron legal-file staging export drifted');
    }

    return errors;
}

function validateReleaseChecksums(shasums: string, contract: ElectronRuntimeContract): string[] {
    const records = shasums.split(/\r?\n/u).map((line) => /^([0-9a-f]{64}) \*(.+)$/u.exec(line));
    const errors: string[] = [];
    for (const target of contract.targets) {
        const pinned: ReadonlyArray<readonly [string, string]> = [
            [target.archive, target.sha256],
            [target.ffmpegArchive, target.ffmpegArchiveSha256],
        ];
        for (const [archive, sha256] of pinned) {
            const matches = records.filter((record) => record?.[2] === archive);
            if (matches.length === 0) {
                errors.push(`${archive}: Electron release checksum record missing`);
            } else if (matches.length > 1) {
                errors.push(`${archive}: Electron release checksum records duplicated (${matches.length})`);
            } else if (matches[0]?.[1] !== sha256) {
                errors.push(`${archive}: Electron release checksum drifted`);
            }
        }
    }
    return errors;
}

export async function validateElectronSourcesOnline(
    root: string,
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    fetcher: typeof fetch = fetch
): Promise<string[]> {
    const errors = validateElectronRuntimeProvenance(root, contract);
    try {
        const response = await fetcher(`https://registry.npmjs.org/electron/${contract.version}`);
        const metadata = (await response.json()) as { dist?: { integrity?: string } };
        if (!response.ok || metadata.dist?.integrity !== contract.integrity) {
            errors.push('Electron npm integrity drifted');
        }
    } catch (error) {
        errors.push(`Electron npm metadata unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    try {
        const response = await fetcher(
            `https://github.com/electron/electron/releases/download/v${contract.version}/SHASUMS256.txt`
        );
        const shasums = await response.text();
        if (!response.ok) {
            errors.push('Electron release checksums drifted');
        } else {
            errors.push(...validateReleaseChecksums(shasums, contract));
        }
    } catch (error) {
        errors.push(
            `Electron release checksums unavailable: ${error instanceof Error ? error.message : String(error)}`
        );
    }

    try {
        const response = await fetcher(`https://raw.githubusercontent.com/electron/electron/${contract.revision}/DEPS`);
        const deps = await response.text();
        if (
            !response.ok ||
            !hasDepsVars(deps, { chromium_version: contract.chromium.version, node_version: contract.node.version })
        ) {
            errors.push('Electron bundled runtime versions drifted');
        }
    } catch (error) {
        errors.push(`Electron DEPS unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    const githubTagCommit = async (repository: string, tag: string): Promise<string> => {
        const ref = await fetcher(`https://api.github.com/repos/${repository}/git/ref/tags/${tag}`);
        const refBody = (await ref.json()) as { object?: { sha?: string; type?: string; url?: string } };
        if (!ref.ok || refBody.object?.sha === undefined) {
            throw new Error(`tag unavailable: ${repository}@${tag}`);
        }
        if (refBody.object.type !== 'tag') {
            return refBody.object.sha;
        }
        if (refBody.object.url === undefined) {
            throw new Error(`tag object unavailable: ${repository}@${tag}`);
        }
        const tagObject = await fetcher(refBody.object.url);
        const tagBody = (await tagObject.json()) as { object?: { sha?: string } };
        if (!tagObject.ok || tagBody.object?.sha === undefined) {
            throw new Error(`tag target unavailable: ${repository}@${tag}`);
        }
        return tagBody.object.sha;
    };

    try {
        const [electronRevision, nodeRevision] = await Promise.all([
            githubTagCommit('electron/electron', `v${contract.version}`),
            githubTagCommit('nodejs/node', contract.node.version),
        ]);
        if (electronRevision !== contract.revision) {
            errors.push('Electron source revision drifted');
        }
        if (nodeRevision !== contract.node.revision) {
            errors.push('Node source revision drifted');
        }
    } catch (error) {
        errors.push(`GitHub source tags unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    try {
        const response = await fetcher(
            `https://chromium.googlesource.com/chromium/src/+/refs/tags/${contract.chromium.version}?format=JSON`
        );
        const body = (await response.text()).replace(/^\)\]\}'\n/u, '');
        const tag = JSON.parse(body) as { commit?: string };
        if (!response.ok || tag.commit !== contract.chromium.revision) {
            errors.push('Chromium source revision drifted');
        }
    } catch (error) {
        errors.push(`Chromium source tag unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    try {
        const depsResponse = await fetcher(
            `https://chromium.googlesource.com/chromium/src/+/${contract.chromium.revision}/DEPS?format=TEXT`
        );
        const deps = Buffer.from(await depsResponse.text(), 'base64').toString('utf8');
        if (!depsResponse.ok || !hasDepsVars(deps, { ffmpeg_revision: contract.ffmpeg.revision })) {
            errors.push('Chromium FFmpeg revision drifted');
        }
        const sourceResponse = await fetcher(
            `https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/${contract.ffmpeg.revision}?format=JSON`
        );
        const sourceBody = (await sourceResponse.text()).replace(/^\)\]\}'\n/u, '');
        const source = JSON.parse(sourceBody) as { commit?: string };
        if (!sourceResponse.ok || source.commit !== contract.ffmpeg.revision) {
            errors.push('FFmpeg source revision drifted');
        }
    } catch (error) {
        errors.push(`FFmpeg source evidence unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    return errors;
}

export function checkElectronRuntimeProvenance(root: string): void {
    const errors = validateElectronRuntimeProvenance(root);
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    process.stdout.write('Electron runtime provenance valid\n');
}

async function checkElectronSourcesOnline(root: string): Promise<void> {
    const errors = await validateElectronSourcesOnline(root);
    if (errors.length > 0) {
        throw new Error(errors.join('\n'));
    }
    process.stdout.write('Electron source and release identities valid\n');
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === new URL(`file://${resolve(entry)}`).href) {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    if (process.argv.includes('--online')) {
        await checkElectronSourcesOnline(root);
    } else {
        checkElectronRuntimeProvenance(root);
    }
}
