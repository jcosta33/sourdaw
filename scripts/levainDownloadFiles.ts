import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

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
        for (const zone of entry.zones) {
            if (typeof zone?.file === 'string') {
                files.add(zone.file);
            }
        }
    }
    return files;
}

export async function readExistingArticulations(manifestPath: string, id: string): Promise<ExistingArticulation[]> {
    if (!existsSync(manifestPath)) {
        return [];
    }
    try {
        const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (
            !manifest ||
            typeof manifest !== 'object' ||
            !('articulations' in manifest) ||
            !Array.isArray(manifest.articulations)
        ) {
            return [];
        }
        const entries: unknown[] = manifest.articulations;
        if (entries.every((entry): entry is ExistingArticulation => entry !== null && typeof entry === 'object')) {
            return entries;
        }
        return [];
    } catch {
        console.warn(`  ⚠️  Could not read manifest for ${id}; rebuilding`);
        return [];
    }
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

export async function hasCompleteSample(path: string): Promise<boolean> {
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
        const header = Buffer.alloc(12);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        return bytesRead === header.length && completeWave(header, metadata.size);
    } finally {
        await file.close();
    }
}
