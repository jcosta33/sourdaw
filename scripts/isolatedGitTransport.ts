import { lstatSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { gitAuthenticatedArgs } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';
import { createIsolatedGitDirectory, releaseIsolatedGitDirectory } from './tokenBearingChildPlacement.ts';

/** Runs git in one repository; the caller fixes the directory and the environment. */
export type GitRunner = {
    capture: (args: string[]) => string;
    run: (args: string[]) => void;
};

/** The only refs a transport carries back: the remote-tracking refs of `origin`. */
const TRACKING_NAMESPACE = 'refs/remotes/origin/';

type TrackingRefs = ReadonlyMap<string, string>;

/**
 * Every lane shares the primary checkout's repository config, `info/attributes` and object store, so
 * a lane can name the filter, merge or diff driver, remote helper, URL rewrite or `http.<url>.*`
 * setting any git command run there will use. No environment value can switch those keys off, because
 * the lane chooses their names. A command holding the token therefore never runs in a lane or the
 * primary: it runs against a fresh git directory whose config the script writes and whose `objects`
 * is the repository's own object store, so fetched objects land where later reads find them and
 * pushes find the objects they send.
 *
 * Only the network commands need the token, and none of them needs a working tree, an index or
 * attributes. Working-tree and object commands (status, diff, merge, show) run in the repository
 * itself without it.
 *
 * The directory starts with the repository's `origin` tracking refs, so fetch negotiation has the
 * local history to offer and `--prune` sees what it may prune. After `body` returns, every tracking
 * ref the transport changed is applied to the repository with its seeded value as the expected old
 * value. A ref another writer moved in the meantime is not a conflict (see `applyTrackingRefChanges`):
 * it keeps a value at or beyond the fetched one and is otherwise set to the fetched one. Any other
 * write failure refuses. Nothing else crosses back.
 */
export function withIsolatedGitTransport<Result>(
    repository: GitRunner,
    credential: { token: string; helperDir: string },
    body: (transport: GitRunner) => Result
): Result {
    const objects = repository.capture(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    if (!isAbsolute(objects)) {
        fail('repository object store did not resolve to an absolute path');
    }
    const objectFormat = repository.capture(['rev-parse', '--show-object-format']);
    if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
        fail(`unsupported repository object format: ${objectFormat}`);
    }
    const seeded = readTrackingRefs(repository.capture(trackingRefsArgs()));
    const gitDir = createIsolatedGitDirectory();
    try {
        writeIsolatedGitDir(gitDir, objects, objectFormat, seeded);
        const isolated = (args: string[]) => [
            `--git-dir=${gitDir}`,
            ...gitAuthenticatedArgs(credential.token, credential.helperDir, args),
        ];
        const result = body({
            capture: (args) => repository.capture(isolated(args)),
            run: (args) => repository.run(isolated(args)),
        });
        const fetched = readTrackingRefs(repository.capture([`--git-dir=${gitDir}`, ...trackingRefsArgs()]));
        applyTrackingRefChanges(repository, seeded, fetched, objectFormat);
        return result;
    } finally {
        releaseIsolatedGitDirectory(gitDir);
        removeIsolatedGitDir(gitDir);
    }
}

function trackingRefsArgs(): string[] {
    return ['for-each-ref', '--format=%(objectname) %(refname) %(symref)', TRACKING_NAMESPACE];
}

/** Symbolic refs such as `origin/HEAD` stay out: writing one through its target would move the target. */
function readTrackingRefs(output: string): TrackingRefs {
    const refs = new Map<string, string>();
    for (const line of output.split('\n')) {
        if (line.trim() === '') {
            continue;
        }
        const [oid, name, symref] = line.trim().split(' ');
        if (oid === undefined || name === undefined || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
            fail(`unreadable tracking ref line: ${line}`);
        }
        if (symref === undefined || symref === '') {
            refs.set(name, oid);
        }
    }
    return refs;
}

/**
 * Automatic gc and maintenance stay off: they would treat every object no isolated ref reaches as
 * garbage in the shared object store.
 */
function isolatedConfig(objectFormat: 'sha1' | 'sha256'): string {
    const lines = [
        '[core]',
        `\trepositoryformatversion = ${objectFormat === 'sha1' ? '0' : '1'}`,
        '\tbare = true',
        '\tlogAllRefUpdates = false',
        '[gc]',
        '\tauto = 0',
        '[maintenance]',
        '\tauto = false',
        '[fetch]',
        '\twriteCommitGraph = false',
    ];
    if (objectFormat === 'sha256') {
        lines.push('[extensions]', '\tobjectFormat = sha256');
    }
    return `${lines.join('\n')}\n`;
}

function writeIsolatedGitDir(
    gitDir: string,
    objects: string,
    objectFormat: 'sha1' | 'sha256',
    seeded: TrackingRefs
): void {
    writeFileSync(join(gitDir, 'config'), isolatedConfig(objectFormat), { mode: 0o600 });
    writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n', { mode: 0o600 });
    mkdirSync(join(gitDir, 'refs', 'heads'), { recursive: true });
    mkdirSync(join(gitDir, 'refs', 'tags'), { recursive: true });
    const packed = Array.from(seeded, ([name, oid]) => `${oid} ${name}\n`).join('');
    writeFileSync(join(gitDir, 'packed-refs'), packed, { mode: 0o600 });
    symlinkSync(objects, join(gitDir, 'objects'), 'dir');
}

/**
 * Pruned refs go first: a fetched ref may nest under a pruned one's name (`feature` replaced by `feature/x`).
 *
 * A tracking ref is a cache of the remote, so another writer moving one during the fetch is not a
 * conflict. Each write is a compare-and-swap against what this transport last saw. When it fails and
 * the ref has moved, the current value decides: a ref another writer already left at the fetched
 * value, or at a descendant of it, stays; any other value is replaced, again as a compare-and-swap
 * against that value. A failure that leaves the ref unchanged (a held lock, a name that collides with
 * another ref, I/O) is not a race and propagates.
 */
function applyTrackingRefChanges(
    repository: GitRunner,
    seeded: TrackingRefs,
    fetched: TrackingRefs,
    objectFormat: 'sha1' | 'sha256'
): void {
    const absent = '0'.repeat(objectFormat === 'sha1' ? 40 : 64);
    for (const [name, oid] of seeded) {
        if (!fetched.has(name)) {
            deleteTrackingRef(repository, name, oid);
        }
    }
    for (const [name, oid] of fetched) {
        const previous = seeded.get(name);
        if (previous !== oid) {
            writeTrackingRef(repository, name, oid, previous ?? absent, absent);
        }
    }
}

const MAX_MOVED_REF_ATTEMPTS = 5;

/** A ref another writer moved or already deleted is left as that writer left it. */
function deleteTrackingRef(repository: GitRunner, name: string, expected: string): void {
    try {
        repository.run(['update-ref', '--no-deref', '-d', name, expected]);
    } catch (error) {
        if (readTrackingRef(repository, name) === expected) {
            throw error;
        }
    }
}

function writeTrackingRef(
    repository: GitRunner,
    name: string,
    oid: string,
    initialExpected: string,
    absent: string
): void {
    let expected = initialExpected;
    for (let attempt = 1; ; attempt += 1) {
        try {
            repository.run(['update-ref', '--no-deref', name, oid, expected]);
            return;
        } catch (error) {
            const current = readTrackingRef(repository, name);
            if (current === undefined && expected === absent) {
                throw error;
            }
            if (current === expected || attempt >= MAX_MOVED_REF_ATTEMPTS) {
                throw error;
            }
            if (current !== undefined && isAtOrBeyond(repository, current, oid)) {
                return;
            }
            expected = current ?? absent;
        }
    }
}

/** The ref's value, or undefined when absent. The exact name is matched: a listing also returns nested refs. */
function readTrackingRef(repository: GitRunner, name: string): string | undefined {
    const output = repository.capture(['for-each-ref', '--format=%(refname) %(objectname)', name]);
    for (const line of output.split('\n')) {
        const [refname, oid] = line.trim().split(' ');
        if (refname === name) {
            return oid;
        }
    }
    return undefined;
}

/** True when `candidate` is `target` or a commit that has `target` in its history. */
function isAtOrBeyond(repository: GitRunner, candidate: string, target: string): boolean {
    return repository.capture(['rev-list', '-n', '1', target, '--not', candidate]) === '';
}

/** The `objects` link is removed on its own first, so the recursive removal never reaches the store. */
function removeIsolatedGitDir(gitDir: string): void {
    const link = join(gitDir, 'objects');
    try {
        if (lstatSync(link).isSymbolicLink()) {
            unlinkSync(link);
        }
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
            throw error;
        }
    }
    rmSync(gitDir, { recursive: true, force: true });
}
