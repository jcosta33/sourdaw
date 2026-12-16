import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { gitObjectSha } from './checkLevainUpstreamProof.ts';
import { LEVAIN_SOURCE } from './levainSource.ts';
import { tokenFreeGitEnv } from './tokenBearingChildPlacement.ts';

const execGit = promisify(execFile);

export function createLevainBlobReader() {
    let directory: string | undefined;
    const env: NodeJS.ProcessEnv = { ...tokenFreeGitEnv(process.env), GIT_TERMINAL_PROMPT: '0' };
    for (const key of [
        'GIT_DIR',
        'GIT_COMMON_DIR',
        'GIT_WORK_TREE',
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
        'GIT_INDEX_FILE',
    ]) {
        delete env[key];
    }
    return {
        async readBlob(id: string): Promise<Buffer> {
            if (!/^[0-9a-f]{40}$/.test(id)) {
                throw new Error('Invalid pinned blob ID');
            }
            if (!directory) {
                directory = await mkdtemp(join(tmpdir(), 'levain-objects-'));
                await execGit('git', ['init', '--bare', '--template=', '--object-format=sha1', directory], {
                    env,
                });
            }
            await execGit(
                'git',
                [
                    '-c',
                    'credential.helper=',
                    '--git-dir',
                    directory,
                    '--no-replace-objects',
                    'fetch',
                    '--no-tags',
                    '--no-write-fetch-head',
                    '--no-recurse-submodules',
                    '--no-auto-maintenance',
                    LEVAIN_SOURCE.repository,
                    id,
                ],
                { env }
            );
            const result = await execGit(
                'git',
                ['--git-dir', directory, '--no-replace-objects', 'cat-file', 'blob', id],
                { env, encoding: 'buffer', maxBuffer: 100 * 1024 * 1024 }
            );
            return result.stdout;
        },
        async close() {
            if (directory) {
                await rm(directory, { recursive: true, force: true });
                directory = undefined;
            }
        },
    };
}

type ExistingArticulation = { type?: unknown; zones?: unknown };

export function isSampleName(name: string): boolean {
    return /^[a-z0-9_#().+ -]+\.wav$/i.test(name);
}

export async function publishDownload(directory: string, filename: string, data: string | Uint8Array): Promise<void> {
    const leaf = basename(filename);
    if (leaf !== filename || (leaf !== 'manifest.json' && !isSampleName(leaf))) {
        throw new Error('Expected a sample or manifest filename');
    }
    // A partial write must never become a cache hit after interruption.
    const temporary = join(directory, `${randomUUID()}.part`);
    try {
        await writeFile(temporary, data, { flag: 'wx' });
        await rename(temporary, join(directory, leaf));
    } finally {
        await rm(temporary, { force: true });
    }
}

export function recordedFiles(entry: ExistingArticulation): Set<string> {
    const files = new Set<string>();
    if (Array.isArray(entry.zones)) {
        const zones: unknown[] = entry.zones;
        for (const zone of zones) {
            if (zone !== null && typeof zone === 'object' && 'file' in zone && typeof zone.file === 'string') {
                files.add(zone.file);
            }
        }
    }
    return files;
}

export function preserveAuthoredZones<
    T extends {
        file: string;
        loKey: number;
        hiKey: number;
        loVel: number;
        hiVel: number;
        rrPos: number;
        rrLen: number;
    },
>(entry: ExistingArticulation, zones: T[]): T[] {
    const recorded = new Map<string, object>();
    if (Array.isArray(entry.zones)) {
        const prior: unknown[] = entry.zones;
        for (const zone of prior) {
            if (
                zone !== null &&
                typeof zone === 'object' &&
                'file' in zone &&
                typeof zone.file === 'string' &&
                !recorded.has(zone.file)
            ) {
                recorded.set(zone.file, zone);
            }
        }
    }
    return zones.map((zone) => {
        const authored = recorded.get(zone.file);
        if (!authored) {
            return zone;
        }
        return {
            ...zone,
            ...authored,
            file: zone.file,
            loKey: zone.loKey,
            hiKey: zone.hiKey,
            loVel: zone.loVel,
            hiVel: zone.hiVel,
            rrPos: zone.rrPos,
            rrLen: zone.rrLen,
        };
    });
}

export async function readExistingManifest(
    manifestPath: string,
    id: string
): Promise<{ metadata: Record<string, unknown>; articulations: ExistingArticulation[] }> {
    if (!existsSync(manifestPath)) {
        return { metadata: {}, articulations: [] };
    }
    try {
        const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (
            !manifest ||
            typeof manifest !== 'object' ||
            !('articulations' in manifest) ||
            !Array.isArray(manifest.articulations)
        ) {
            return { metadata: {}, articulations: [] };
        }
        const { articulations, ...metadata } = manifest;
        const entries: unknown[] = articulations;
        if (entries.every((entry): entry is ExistingArticulation => entry !== null && typeof entry === 'object')) {
            return { metadata, articulations: entries };
        }
        return { metadata: {}, articulations: [] };
    } catch {
        console.warn(`  ⚠️  Could not read manifest for ${id}; rebuilding`);
        return { metadata: {}, articulations: [] };
    }
}

export function pinnedDirectFiles(
    blobs: ReadonlyMap<string, string>,
    path: string,
    parseable: (name: string) => boolean
): Set<string> {
    const prefix = `${path}/`;
    const files = new Set<string>();
    for (const key of blobs.keys()) {
        if (!key.startsWith(prefix)) {
            continue;
        }
        const name = key.slice(prefix.length);
        if (isSampleName(name) && parseable(name)) {
            files.add(name);
        }
    }
    return files;
}

export function hasCompleteRecordedFiles(entry: ExistingArticulation, expected: Set<string>): boolean {
    if (!Array.isArray(entry.zones)) {
        return false;
    }
    const current = recordedFiles(entry);
    return (
        entry.zones.length === current.size &&
        current.size === expected.size &&
        [...current].every((file) => expected.has(file))
    );
}

export function completeWave(header: Buffer, size: number): boolean {
    return (
        size >= 44 &&
        header.length >= 12 &&
        header.toString('latin1', 0, 4) === 'RIFF' &&
        header.toString('latin1', 8, 12) === 'WAVE' &&
        header.readUInt32LE(4) + 8 === size
    );
}

export async function hasCompleteSample(path: string, expected: string): Promise<boolean> {
    let file;
    try {
        file = await open(path, 'r');
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
    try {
        const metadata = await file.stat();
        if (!metadata.isFile()) {
            throw new Error('Expected a regular sample file');
        }
        const sample = await file.readFile();
        return completeWave(sample, metadata.size) && gitObjectSha('blob', sample) === expected;
    } finally {
        await file.close();
    }
}

export async function allSamplesCached(
    directory: string,
    files: Set<string>,
    vscoPath: string,
    blobs: ReadonlyMap<string, string>
): Promise<boolean> {
    for (const file of files) {
        const expected = blobs.get(`${vscoPath}/${file}`);
        if (!expected || !(await hasCompleteSample(join(directory, file), expected))) {
            return false;
        }
    }
    return true;
}

export async function downloadSample(
    vscoPath: string,
    directory: string,
    filename: string,
    blobs: ReadonlyMap<string, string>,
    readBlob: (id: string) => Promise<Buffer>
) {
    const localPath = join(directory, filename);
    const sourcePath = `${vscoPath}/${filename}`;
    const expected = blobs.get(sourcePath);
    if (!expected) {
        throw new Error('Sample absent from pinned upstream tree');
    }
    if (await hasCompleteSample(localPath, expected)) {
        return 'cached';
    }
    const sample = await readBlob(expected);
    if (!completeWave(sample, sample.length)) {
        throw new Error('Incomplete or invalid WAV response');
    }
    if (gitObjectSha('blob', sample) !== expected) {
        throw new Error('Sample content differs from pinned upstream blob');
    }
    await publishDownload(directory, filename, sample);
    return 'downloaded';
}
