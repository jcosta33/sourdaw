import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export const REVIEW_DIFF_MAX_BYTES = 512 * 1024 * 1024;

const REVIEW_DIFF_OPTIONS = [
    '--no-ext-diff',
    '--no-textconv',
    '--text',
    '--ignore-submodules=none',
    '--no-relative',
] as const;

/** Every review range read ignores the owner-writable shared commit-graph, whatever the caller's env. */
const REVIEW_GIT_CONFIG = ['-c', 'core.commitGraph=false'] as const;

/**
 * Git arguments shared by the signed worker diff and the canonical review bundle diff.
 *
 * Both callers run from the protected primary so `.gitattributes` comes from one tree. `--text`
 * keeps a lane-writable shared `-diff` attribute or `diff.<driver>.binary` config from redacting
 * the change from both copies, `--ignore-submodules=none` overrides a shared
 * `diff.ignoreSubmodules=all`, `--no-relative` refuses a shared `diff.relative=true` paired with a
 * main-worktree `core.worktree` ancestor that would otherwise hide every changed path, and the
 * program-aware options refuse lane-configured diff drivers.
 */
export function reviewDiffGitArgs(baseSha: string, headSha: string): string[] {
    return ['diff', ...REVIEW_DIFF_OPTIONS, `${baseSha}...${headSha}`];
}

/** Numstat counterpart of `reviewDiffGitArgs`, with the same content and submodule rules. */
export function reviewNumstatGitArgs(baseSha: string, headSha: string): string[] {
    return ['diff', '--numstat', '-z', ...REVIEW_DIFF_OPTIONS, `${baseSha}...${headSha}`];
}

type GitObjectType = 'commit' | 'tree' | 'blob';

/** Runs one git command against the object store; the result is raw bytes, not decoded text. */
export type ReviewObjectReader = (args: string[], input?: string) => Buffer;

function fail(message: string): never {
    throw new Error(message);
}

function objectFormat(baseSha: string, headSha: string): { algorithm: 'sha1' | 'sha256'; width: number } {
    if (/^[0-9a-f]{40}$/u.test(baseSha) && /^[0-9a-f]{40}$/u.test(headSha)) {
        return { algorithm: 'sha1', width: 40 };
    }
    if (/^[0-9a-f]{64}$/u.test(baseSha) && /^[0-9a-f]{64}$/u.test(headSha)) {
        return { algorithm: 'sha256', width: 64 };
    }
    return fail('invalid review range');
}

function rawField(fields: string[], index: number): string {
    const value = fields[index];
    if (value === undefined) {
        return fail('unexpected git diff --raw output');
    }
    return value;
}

function reviewedTreeObjects(listing: Buffer, width: number): { trees: string[]; contractBlobs: string[] } {
    const trees: string[] = [];
    const contractBlobs: string[] = [];
    for (const entry of listing.toString('utf8').split('\0')) {
        if (entry === '') {
            continue;
        }
        const tab = entry.indexOf('\t');
        if (tab < 0) {
            return fail('unexpected git ls-tree output');
        }
        const [mode, type, id] = entry.slice(0, tab).split(' ');
        if (mode === undefined || type === undefined || id === undefined) {
            return fail('unexpected git ls-tree output');
        }
        if (type === 'tree') {
            if (mode !== '040000' || id.length !== width || !/^[0-9a-f]+$/u.test(id)) {
                return fail('unexpected git ls-tree output');
            }
            trees.push(id);
            continue;
        }
        if (type !== 'blob') {
            continue;
        }
        const path = entry.slice(tab + 1);
        if (path !== 'AGENTS.md' && path !== 'CLAUDE.md' && !path.startsWith('.agents/decisions/')) {
            continue;
        }
        if (id.length !== width || !/^[0-9a-f]+$/u.test(id)) {
            return fail('unexpected git ls-tree output');
        }
        contractBlobs.push(id);
    }
    return { trees, contractBlobs };
}

function changedBlobIds(raw: Buffer, width: number): string[] {
    const ids = new Set<string>();
    const zero = '0'.repeat(width);
    const tokens = raw.toString('utf8').split('\0');
    let index = 0;
    while (index < tokens.length) {
        const token = rawField(tokens, index);
        index += 1;
        if (token === '') {
            continue;
        }
        if (!token.startsWith(':')) {
            return fail('unexpected git diff --raw output');
        }
        const fields = token.slice(1).split(' ');
        if (fields.length !== 5) {
            return fail('unexpected git diff --raw output');
        }
        const oldMode = rawField(fields, 0);
        const newMode = rawField(fields, 1);
        const oldId = rawField(fields, 2);
        const newId = rawField(fields, 3);
        const status = rawField(fields, 4);
        if (
            !/^[0-7]{6}$/u.test(oldMode) ||
            !/^[0-7]{6}$/u.test(newMode) ||
            oldId.length !== width ||
            newId.length !== width ||
            !/^[0-9a-f]+$/u.test(oldId) ||
            !/^[0-9a-f]+$/u.test(newId) ||
            !/^[A-Z]/u.test(status)
        ) {
            return fail('unexpected git diff --raw output');
        }
        if (oldMode !== '160000' && oldId !== zero) {
            ids.add(oldId);
        }
        if (newMode !== '160000' && newId !== zero) {
            ids.add(newId);
        }
        const letter = status.slice(0, 1);
        index += letter === 'R' || letter === 'C' ? 2 : 1;
    }
    return [...ids];
}

function policyAncestorCommit(baseSha: string, policyPin: string, read: ReviewObjectReader): string {
    try {
        return read(['merge-base', '--all', baseSha, policyPin]).toString('ascii').trim();
    } catch {
        return '';
    }
}

function verifyObjectHashes(
    expected: ReadonlyMap<string, GitObjectType>,
    algorithm: 'sha1' | 'sha256',
    width: number,
    read: ReviewObjectReader
): void {
    const ids = [...expected.keys()];
    if (ids.length === 0) {
        return;
    }
    const output = read(['cat-file', '--batch'], `${ids.join('\n')}\n`);
    const remaining = new Set(ids);
    let offset = 0;
    while (offset < output.length) {
        const headerEnd = output.indexOf(0x0a, offset);
        if (headerEnd < 0) {
            fail('malformed git object stream');
        }
        const header = output.subarray(offset, headerEnd).toString('ascii');
        if (header.endsWith(' missing')) {
            fail(`review range object ${header.slice(0, -' missing'.length)} is missing`);
        }
        const [id, type, sizeText] = header.split(' ');
        if (
            id === undefined ||
            type === undefined ||
            sizeText === undefined ||
            id.length !== width ||
            !/^[0-9a-f]+$/u.test(id) ||
            !['commit', 'tree', 'blob'].includes(type)
        ) {
            fail('malformed git object stream');
        }
        const size = Number(sizeText);
        if (!Number.isSafeInteger(size) || size < 0) {
            fail('malformed git object stream');
        }
        const contentStart = headerEnd + 1;
        const contentEnd = contentStart + size;
        if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
            fail('malformed git object stream');
        }
        const content = output.subarray(contentStart, contentEnd);
        const actual = createHash(algorithm)
            .update(`${type} ${String(size)}\0`)
            .update(content)
            .digest('hex');
        if (actual !== id) {
            fail(`${type} object ${id} hashes to ${actual}; refusing forged review objects`);
        }
        if (remaining.delete(id) === false) {
            fail(`unexpected git object ${id}`);
        }
        if (expected.get(id) !== type) {
            fail(`review range object ${id} is a ${type}, not the expected object type`);
        }
        offset = contentEnd + 1;
    }
    if (remaining.size > 0) {
        fail(`review range object verification incomplete; ${String(remaining.size)} objects unread`);
    }
}

/**
 * Rehashes every object the review diff reads from the two endpoint commits: their full commit
 * ancestry (which merge-base walks), every tree in the endpoint snapshots, every blob in a changed
 * path, and the unchanged contract/policy blobs read with `git show` (root AGENTS.md and CLAUDE.md,
 * the root decision files, and the policy AGENTS.md of the merge-base ancestor with an optional
 * trusted pin). Git trusts object bytes stored under an id, so a lane sharing the object store can
 * otherwise plant forged bytes that `git diff` reports as an authoritative patch or that flip the
 * review policy.
 *
 * Returns the verified commits so a caller may accept only a merge base drawn from them.
 */
export type ReviewRangeVerification = { policyPin?: string };

export function verifyReviewRangeObjects(
    baseSha: string,
    headSha: string,
    read: ReviewObjectReader,
    options: ReviewRangeVerification = {}
): ReadonlySet<string> {
    const readRange: ReviewObjectReader = (args, input) => read([...REVIEW_GIT_CONFIG, ...args], input);
    const { algorithm, width } = objectFormat(baseSha, headSha);
    const expected = new Map<string, GitObjectType>();
    const expectObject = (id: string, type: GitObjectType): void => {
        const previous = expected.get(id);
        if (previous !== undefined && previous !== type) {
            fail(`review range object ${id} appears as both ${previous} and ${type}`);
        }
        expected.set(id, type);
    };
    const isOid = (value: string): boolean => value.length === width && /^[0-9a-f]+$/u.test(value);
    const commits = new Set<string>();
    for (const commit of readRange(['rev-list', baseSha, headSha]).toString('ascii').split('\n')) {
        if (commit === '') {
            continue;
        }
        if (!isOid(commit)) {
            fail('unexpected git rev-list output');
        }
        commits.add(commit);
        expectObject(commit, 'commit');
    }
    let mergeBase: string;
    try {
        mergeBase = readRange(['merge-base', baseSha, headSha]).toString('ascii').trim();
    } catch {
        return fail('review range has no merge base');
    }
    if (!isOid(mergeBase) || !commits.has(mergeBase)) {
        fail('review merge base is not a verified commit');
    }
    const endpoints = new Set<string>([baseSha, headSha, mergeBase]);
    const policyPin = options.policyPin;
    if (policyPin !== undefined && isOid(policyPin)) {
        const policyAncestor = policyAncestorCommit(baseSha, policyPin, readRange);
        if (policyAncestor !== '' && isOid(policyAncestor)) {
            if (!commits.has(policyAncestor)) {
                fail('review policy ancestor is not a verified commit');
            }
            endpoints.add(policyAncestor);
        }
    }
    for (const endpoint of endpoints) {
        const listed = reviewedTreeObjects(readRange(['ls-tree', '-r', '-t', '-z', '--full-tree', endpoint]), width);
        for (const tree of listed.trees) {
            expectObject(tree, 'tree');
        }
        for (const blob of listed.contractBlobs) {
            expectObject(blob, 'blob');
        }
    }
    for (const root of readRange(['rev-parse', ...Array.from(endpoints, (endpoint) => `${endpoint}^{tree}`)])
        .toString('ascii')
        .split('\n')) {
        if (root === '') {
            continue;
        }
        if (!isOid(root)) {
            fail('unexpected git rev-parse output');
        }
        expectObject(root, 'tree');
    }
    const raw = readRange(['diff', '--raw', '-z', '--no-abbrev', ...REVIEW_DIFF_OPTIONS, `${baseSha}...${headSha}`]);
    for (const blob of changedBlobIds(raw, width)) {
        expectObject(blob, 'blob');
    }
    verifyObjectHashes(expected, algorithm, width, read);
    return commits;
}

function reviewObjectReader(primaryRoot: string, env: NodeJS.ProcessEnv): ReviewObjectReader {
    return (args, input) =>
        execFileSync('git', [...REVIEW_GIT_CONFIG, ...args], {
            cwd: primaryRoot,
            env,
            maxBuffer: REVIEW_DIFF_MAX_BYTES,
            input,
        });
}

function readReviewDiff(primaryRoot: string, baseSha: string, headSha: string, env: NodeJS.ProcessEnv): Buffer {
    return execFileSync('git', [...REVIEW_GIT_CONFIG, ...reviewDiffGitArgs(baseSha, headSha)], {
        cwd: primaryRoot,
        env,
        maxBuffer: REVIEW_DIFF_MAX_BYTES,
    });
}

export function captureReviewDiff(
    primaryRoot: string,
    baseSha: string,
    headSha: string,
    env: NodeJS.ProcessEnv
): Buffer {
    verifyReviewRangeObjects(baseSha, headSha, reviewObjectReader(primaryRoot, env));
    return readReviewDiff(primaryRoot, baseSha, headSha, env);
}

/**
 * Verify the base tip and head, then derive the range from their verified merge base. A base tip
 * that is not an ancestor of the head is hashed before `git merge-base` ever walks it.
 */
export function captureReviewDiffFromTip(
    primaryRoot: string,
    baseTipSha: string,
    headSha: string,
    env: NodeJS.ProcessEnv
): { baseSha: string; patch: Buffer } {
    const verifiedCommits = verifyReviewRangeObjects(baseTipSha, headSha, reviewObjectReader(primaryRoot, env));
    const baseSha = execFileSync('git', [...REVIEW_GIT_CONFIG, 'merge-base', baseTipSha, headSha], {
        cwd: primaryRoot,
        env,
    })
        .toString('ascii')
        .trim();
    if (!verifiedCommits.has(baseSha)) {
        fail('review merge base is not a verified commit');
    }
    return { baseSha, patch: readReviewDiff(primaryRoot, baseSha, headSha, env) };
}

type ReviewDiffOutput = {
    baseSha: string;
    headSha: string;
    digest: string;
    patch: Buffer;
};

async function writeStdout(bytes: Buffer): Promise<void> {
    if (process.stdout.write(bytes)) {
        return;
    }
    await new Promise<void>((resolve) => {
        process.stdout.once('drain', () => resolve());
    });
}

async function writeJsonString(bytes: Buffer): Promise<void> {
    const decoder = new StringDecoder('utf8');
    const chunkBytes = 1024 * 1024;
    let pendingHighSurrogate = '';
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        let text = pendingHighSurrogate + decoder.write(bytes.subarray(offset, offset + chunkBytes));
        pendingHighSurrogate = '';
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
            pendingHighSurrogate = text.slice(-1);
            text = text.slice(0, -1);
        }
        if (text !== '') {
            await writeStdout(Buffer.from(JSON.stringify(text).slice(1, -1)));
        }
    }
    const tail = pendingHighSurrogate + decoder.end();
    if (tail !== '') {
        await writeStdout(Buffer.from(JSON.stringify(tail).slice(1, -1)));
    }
}

export async function writeReviewDiffJson(diff: ReviewDiffOutput): Promise<void> {
    await writeStdout(
        Buffer.from(
            `{"baseSha":${JSON.stringify(diff.baseSha)},"headSha":${JSON.stringify(diff.headSha)},"digest":${JSON.stringify(diff.digest)},"patch":"`
        )
    );
    await writeJsonString(diff.patch);
    await writeStdout(Buffer.from('","patchBase64":"'));
    const chunkBytes = 3 * 1024 * 1024;
    for (let offset = 0; offset < diff.patch.length; offset += chunkBytes) {
        await writeStdout(Buffer.from(diff.patch.subarray(offset, offset + chunkBytes).toString('base64')));
    }
    await writeStdout(Buffer.from('"}\n'));
}
