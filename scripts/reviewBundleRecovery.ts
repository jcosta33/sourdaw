import { existsSync, lstatSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { fail } from './prContract.ts';

export type ReviewBundleContext = {
    pr: number;
    baseRefName: string;
    baseSha: string;
    headSha: string;
};

export function assertBundleSwapTargetAbsent(target: string, kind: 'replacement' | 'staging'): void {
    if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
        fail(`review bundle ${kind} target exists: ${target}; inspect preserved evidence before retrying`);
    }
}

export function hasCanonicalBundle(destination: string): boolean {
    const entry = lstatSync(destination, { throwIfNoEntry: false });
    if (entry === undefined) {
        return false;
    }
    if (!entry.isDirectory()) {
        fail(`unsafe review bundle destination: ${destination}; retain artifacts and inspect its type before retrying`);
    }
    return true;
}

export function bundleSiblingPid(name: string, prefix: string): number | undefined {
    if (!name.startsWith(prefix)) {
        return undefined;
    }
    const match = name.slice(prefix.length).match(/^(\d+)-\d+$/u);
    const pid = Number(match?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return undefined;
    }
    return pid;
}

type RecoveryReaders = {
    parseContext: (contents: string, label: string) => ReviewBundleContext;
    readGeneratedSet: (destination: string) => ReadonlySet<string> | undefined;
};

type BundleFiles = Record<string, string | Buffer>;

type RecoverySelection = { previous: string; stages: string[] };

function selectPrevious(
    destination: string,
    checkProcessAlive: (pid: number) => boolean,
    message: string
): RecoverySelection | undefined {
    const siblings = readdirSync(dirname(destination), { withFileTypes: true });
    const stagingPrefix = `${basename(destination)}.staging-`;
    const stages: string[] = [];
    for (const entry of siblings) {
        if (!entry.name.startsWith(stagingPrefix)) {
            continue;
        }
        const pid = bundleSiblingPid(entry.name, stagingPrefix);
        if (!entry.isDirectory() || pid === undefined || checkProcessAlive(pid)) {
            fail(message);
        }
        stages.push(join(dirname(destination), entry.name));
    }
    const prefix = `${basename(destination)}.previous-`;
    const candidates = siblings.filter((entry) => entry.name.startsWith(prefix));
    if (candidates.length === 0) {
        if (stages.length > 0) {
            fail(message);
        }
        return undefined;
    }
    const candidate = candidates[0];
    if (candidates.length !== 1 || candidate === undefined || !candidate.isDirectory()) {
        fail(message);
    }
    const pid = bundleSiblingPid(candidate.name, prefix);
    if (pid === undefined || checkProcessAlive(pid)) {
        fail(message);
    }
    return { previous: join(dirname(destination), candidate.name), stages };
}

function assertComparison(
    previous: string,
    destination: string,
    files: BundleFiles,
    readers: RecoveryReaders,
    message: string
): void {
    const manifestPath = join(previous, 'manifest.json');
    const patchPath = join(previous, 'diff.patch');
    if (
        !lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile() ||
        !lstatSync(patchPath, { throwIfNoEntry: false })?.isFile()
    ) {
        fail(message);
    }
    const expected = readers.parseContext((files['manifest.json'] ?? '').toString(), destination);
    const priorManifest = readFileSync(manifestPath, 'utf8');
    let original: ReviewBundleContext;
    try {
        original = readers.parseContext(priorManifest, previous);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        fail(`${message}: ${detail}`);
    }
    const freshPatch = files['diff.patch'];
    if (
        original.pr !== expected.pr ||
        original.baseRefName !== expected.baseRefName ||
        original.baseSha !== expected.baseSha ||
        original.headSha !== expected.headSha ||
        freshPatch === undefined
    ) {
        fail(message);
    }
    const expectedPatch = typeof freshPatch === 'string' ? Buffer.from(freshPatch) : freshPatch;
    if (!readFileSync(patchPath).equals(expectedPatch)) {
        fail(message);
    }
}

function assertGeneratedFile(previous: string, path: string, contents: string | Buffer, message: string): void {
    let parent = previous;
    for (const component of path.split('/').slice(0, -1)) {
        parent = join(parent, component);
        if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
            fail(message);
        }
    }
    if (!lstatSync(join(previous, path), { throwIfNoEntry: false })?.isFile()) {
        fail(message);
    }
    if (path === 'pr.md' || path === 'diff.patch') {
        return;
    }
    const expectedBytes = typeof contents === 'string' ? Buffer.from(contents) : contents;
    if (!readFileSync(join(previous, path)).equals(expectedBytes)) {
        fail(message);
    }
}

function assertGeneratedMaterial(
    previous: string,
    files: BundleFiles,
    readers: RecoveryReaders,
    message: string
): void {
    const expectedGenerated = Object.keys(files);
    const previousGenerated = readers.readGeneratedSet(previous);
    if (
        previousGenerated === undefined ||
        previousGenerated.size !== expectedGenerated.length ||
        expectedGenerated.some((path) => !previousGenerated.has(path))
    ) {
        fail(message);
    }
    for (const [path, contents] of Object.entries(files)) {
        assertGeneratedFile(previous, path, contents, message);
    }
}

function assertRecoverableTree(directory: string, message: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            assertRecoverableTree(join(directory, entry.name), message);
            continue;
        }
        if (!entry.isFile()) {
            fail(message);
        }
    }
}

export function recoverInterruptedBundle(
    destination: string,
    files: BundleFiles,
    checkProcessAlive: (pid: number) => boolean,
    readers: RecoveryReaders
): boolean {
    if (hasCanonicalBundle(destination) || !existsSync(dirname(destination))) {
        return false;
    }
    const message = `review bundle recovery uncertain: ${destination}; inspect preserved siblings before retrying`;
    const selection = selectPrevious(destination, checkProcessAlive, message);
    if (selection === undefined) {
        return false;
    }
    const { previous, stages } = selection;
    assertComparison(previous, destination, files, readers, message);
    assertGeneratedMaterial(previous, files, readers, message);
    assertRecoverableTree(previous, message);
    for (const staging of stages) {
        assertRecoverableTree(staging, message);
    }
    renameSync(previous, destination);
    return true;
}
