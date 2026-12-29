import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export type ArchiveEntry = {
    path: string;
    type: 'file' | 'directory' | 'symlink';
    expandedBytes: number;
    mode: number;
};

export const TREE_OBJECTS_PACK_MAX_BYTES = 64 * 1024 * 1024;

const LS_TREE_MAX_BUFFER = 64 * 1024 * 1024;
const TREE_OBJECT_MAX_BYTES = 16 * 1024 * 1024;
const GIT_SHA1_HEX = /^[0-9a-f]{40}$/u;
const TREE_MODES: ReadonlySet<string> = new Set(['40000', '100644', '100755', '120000', '160000']);

type GitBlobMode = '100644' | '100755' | '120000';
type GitTreeMode = '40000' | GitBlobMode | '160000';
type RawTreeEntry = { mode: GitTreeMode; name: string; digestHex: string; digest: Buffer };
type ExpectedGitFile = { mode: GitBlobMode; digest: Buffer };
type PendingTree = { sha1: string; path: string };
type TreeExpectation = {
    files: Map<string, ExpectedGitFile>;
    directories: Set<string>;
    gitlinks: Set<string>;
};
type TreeCheckInput = {
    rootTreeSha1: string;
    pack: Buffer;
    entries: readonly ArchiveEntry[];
    blobs: ReadonlyMap<string, Buffer>;
    prefix: string;
};

export function gitObjectHasher(type: 'blob' | 'tree', size: number) {
    return createHash('sha1').update(`${type} ${size}\0`);
}

function isTreeMode(value: string): value is GitTreeMode {
    return TREE_MODES.has(value);
}

function isBlobMode(value: GitTreeMode): value is GitBlobMode {
    return value !== '40000' && value !== '160000';
}

function isValidTreeName(name: string): boolean {
    if (name === '' || name === '.' || name === '..' || name.includes('\0') || name.includes('\uFFFD')) {
        return false;
    }
    return !name.includes('/') && !name.includes('\\');
}

function readRawTreeEntry(raw: Buffer, offset: number): { entry: RawTreeEntry; nextOffset: number } {
    const space = raw.indexOf(0x20, offset);
    if (space === -1 || space === offset) {
        throw new Error('invalid raw Git tree entry header');
    }
    const mode = raw.toString('ascii', offset, space);
    if (!isTreeMode(mode)) {
        throw new Error('unsupported mode in raw Git tree object');
    }
    const nul = raw.indexOf(0, space + 1);
    if (nul === -1 || nul === space + 1 || nul + 21 > raw.length) {
        throw new Error('truncated raw Git tree entry');
    }
    const name = raw.toString('utf8', space + 1, nul);
    if (!isValidTreeName(name) || Buffer.byteLength(name, 'utf8') !== nul - (space + 1)) {
        throw new Error('invalid path name in raw Git tree entry');
    }
    const digest = Buffer.from(raw.subarray(nul + 1, nul + 21));
    return { entry: { mode, name, digestHex: digest.toString('hex'), digest }, nextOffset: nul + 21 };
}

function parseRawTree(raw: Buffer): RawTreeEntry[] {
    const entries: RawTreeEntry[] = [];
    let offset = 0;
    while (offset < raw.length) {
        const parsed = readRawTreeEntry(raw, offset);
        entries.push(parsed.entry);
        offset = parsed.nextOffset;
    }
    return entries;
}

function childGitPath(parent: string, name: string): string {
    if (parent === '') {
        return name;
    }
    return `${parent}/${name}`;
}

function addTreeChild(entry: RawTreeEntry, relPath: string, pending: PendingTree[], expected: TreeExpectation): void {
    if (entry.mode === '40000') {
        expected.directories.add(relPath);
        pending.push({ sha1: entry.digestHex, path: relPath });
        return;
    }
    if (entry.mode === '160000') {
        expected.gitlinks.add(relPath);
        return;
    }
    if (isBlobMode(entry.mode) && !expected.files.has(relPath)) {
        expected.files.set(relPath, { mode: entry.mode, digest: entry.digest });
    }
}

function collectTreeExpectation(rootTreeSha1: string, trees: ReadonlyMap<string, Buffer>): TreeExpectation {
    const expected: TreeExpectation = { files: new Map(), directories: new Set(), gitlinks: new Set() };
    const pending: PendingTree[] = [{ sha1: rootTreeSha1, path: '' }];
    const visited = new Set<string>();
    while (pending.length > 0) {
        const current = pending.pop();
        if (current === undefined) {
            break;
        }
        const visitKey = `${current.sha1}\0${current.path}`;
        if (visited.has(visitKey)) {
            continue;
        }
        visited.add(visitKey);
        const raw = trees.get(current.sha1);
        if (raw === undefined) {
            throw new Error('tree object pack is missing a reachable tree');
        }
        for (const entry of parseRawTree(raw)) {
            addTreeChild(entry, childGitPath(current.path, entry.name), pending, expected);
        }
    }
    return expected;
}

function decodeTreeObjectPack(pack: Buffer): Map<string, Buffer> {
    const trees = new Map<string, Buffer>();
    let offset = 0;
    while (offset < pack.length) {
        if (offset + 4 > pack.length) {
            throw new Error('truncated tree object pack frame header');
        }
        const size = pack.readUInt32BE(offset);
        if (size === 0 || offset + 4 + size > pack.length) {
            throw new Error('invalid tree object pack frame length');
        }
        const raw = Buffer.from(pack.subarray(offset + 4, offset + 4 + size));
        parseRawTree(raw);
        const sha1 = gitObjectHasher('tree', raw.length).update(raw).digest('hex');
        if (trees.has(sha1)) {
            throw new Error('duplicate tree object in pack');
        }
        trees.set(sha1, raw);
        offset += 4 + size;
    }
    return trees;
}

function tarEntryMatchesBlobMode(tarEntry: ArchiveEntry, mode: GitBlobMode): boolean {
    if (mode === '120000') {
        return tarEntry.type === 'symlink';
    }
    if (tarEntry.type !== 'file') {
        return false;
    }
    if (mode === '100755') {
        return (tarEntry.mode & 0o100) !== 0;
    }
    return (tarEntry.mode & 0o100) === 0;
}

function expectedFilesMatch(
    entriesByPath: ReadonlyMap<string, ArchiveEntry>,
    blobs: ReadonlyMap<string, Buffer>,
    expected: ReadonlyMap<string, ExpectedGitFile>,
    prefix: string
): boolean {
    if (blobs.size !== expected.size) {
        return false;
    }
    for (const [relPath, file] of expected) {
        const fullPath = `${prefix}/${relPath}`;
        const actualDigest = blobs.get(fullPath);
        const tarEntry = entriesByPath.get(fullPath);
        if (actualDigest === undefined || !actualDigest.equals(file.digest)) {
            return false;
        }
        if (tarEntry === undefined || !tarEntryMatchesBlobMode(tarEntry, file.mode)) {
            return false;
        }
    }
    return true;
}

function directoriesMatch(entries: readonly ArchiveEntry[], prefix: string, expected: TreeExpectation): boolean {
    for (const entry of entries) {
        if (entry.type !== 'directory' || entry.path === prefix) {
            continue;
        }
        if (!entry.path.startsWith(`${prefix}/`)) {
            return false;
        }
        const relDir = entry.path.slice(prefix.length + 1);
        if (!expected.directories.has(relDir) && !expected.gitlinks.has(relDir)) {
            return false;
        }
    }
    return true;
}

export function verifySourceArchiveAgainstTrees(input: TreeCheckInput): boolean {
    try {
        const trees = decodeTreeObjectPack(input.pack);
        if (!trees.has(input.rootTreeSha1)) {
            return false;
        }
        const expected = collectTreeExpectation(input.rootTreeSha1, trees);
        const entriesByPath = new Map(input.entries.map((entry) => [entry.path, entry]));
        const filesMatch = expectedFilesMatch(entriesByPath, input.blobs, expected.files, input.prefix);
        return filesMatch && directoriesMatch(input.entries, input.prefix, expected);
    } catch {
        return false;
    }
}

function lsTreeTreeShas(checkout: string, revision: string): Set<string> {
    const output = execFileSync('git', ['ls-tree', '-r', '-t', revision], {
        cwd: checkout,
        encoding: 'utf8',
        maxBuffer: LS_TREE_MAX_BUFFER,
    });
    const shas = new Set<string>();
    for (const line of output.split('\n')) {
        if (line === '') {
            continue;
        }
        const tab = line.indexOf('\t');
        const fields = line.slice(0, tab === -1 ? line.length : tab).split(' ');
        const type = fields[1];
        const sha = fields[2];
        if (fields.length !== 3 || type === undefined || sha === undefined) {
            throw new Error('unexpected git ls-tree output line');
        }
        if (type === 'tree') {
            if (!GIT_SHA1_HEX.test(sha)) {
                throw new Error('invalid tree SHA-1 from git ls-tree');
            }
            shas.add(sha);
        }
    }
    const rootTree = execFileSync('git', ['rev-parse', `${revision}^{tree}`], {
        cwd: checkout,
        encoding: 'utf8',
        maxBuffer: TREE_OBJECT_MAX_BYTES,
    }).trim();
    if (!GIT_SHA1_HEX.test(rootTree)) {
        throw new Error('invalid root tree SHA-1 from git rev-parse');
    }
    shas.add(rootTree);
    return shas;
}

export function readGitTreeObjectsPack(checkout: string, revision: string): Buffer {
    const shas = [...lsTreeTreeShas(checkout, revision)].sort();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (const sha of shas) {
        const raw = execFileSync('git', ['cat-file', 'tree', sha], {
            cwd: checkout,
            maxBuffer: TREE_OBJECT_MAX_BYTES,
        });
        const header = Buffer.alloc(4);
        header.writeUInt32BE(raw.length);
        totalBytes += 4 + raw.length;
        if (totalBytes > TREE_OBJECTS_PACK_MAX_BYTES) {
            throw new Error('tree object pack exceeds the byte limit');
        }
        chunks.push(header, raw);
    }
    return Buffer.concat(chunks, totalBytes);
}
