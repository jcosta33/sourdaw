import { lstatSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
 * ref the fetch changed (updated, created or pruned) ends at the fetched value, or absent when
 * pruned, or the call throws; a value another writer left on such a ref is never kept. A ref the
 * fetch did not change stays as the repository holds it (see `reconcileTrackingRefs`). Any write
 * failure that is not a move by another writer refuses. Nothing else crosses back.
 */
export function withIsolatedGitTransport<Result>(
    repository: GitRunner,
    credential: { token: string; helperDir: string },
    body: (transport: GitRunner) => Result
): Result {
    const gitDir = createIsolatedGitDirectory();
    try {
        const { objectFormat, seeded } = prepareIsolatedGitDir(repository, gitDir);
        const isolated = (args: string[]) => [
            `--git-dir=${gitDir}`,
            ...gitAuthenticatedArgs(credential.token, credential.helperDir, args),
        ];
        const result = body({
            capture: (args) => repository.capture(isolated(args)),
            run: (args) => repository.run(isolated(args)),
        });
        const fetched = readTrackingRefs(repository.capture([`--git-dir=${gitDir}`, ...trackingRefsArgs()]));
        reconcileTrackingRefs(repository, seeded, fetched, objectFormat);
        return result;
    } finally {
        releaseIsolatedGitDirectory(gitDir);
        removeIsolatedGitDir(gitDir);
    }
}

export function withIsolatedReadGitTransport<Result>(
    repository: GitRunner,
    body: (transport: GitRunner) => Result
): Result {
    const gitDir = mkdtempSync(join(tmpdir(), 'sourdaw-git-read-transport-'));
    try {
        prepareIsolatedGitDir(repository, gitDir);
        const isolated = (args: string[]) => [`--git-dir=${gitDir}`, ...args];
        return body({
            capture: (args) => repository.capture(isolated(args)),
            run: (args) => repository.run(isolated(args)),
        });
    } finally {
        removeIsolatedGitDir(gitDir);
    }
}

function prepareIsolatedGitDir(
    repository: GitRunner,
    gitDir: string
): { objectFormat: 'sha1' | 'sha256'; seeded: TrackingRefs } {
    const objects = repository.capture(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    if (!isAbsolute(objects)) {
        fail('repository object store did not resolve to an absolute path');
    }
    const objectFormat = repository.capture(['rev-parse', '--show-object-format']);
    if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
        fail(`unsupported repository object format: ${objectFormat}`);
    }
    const seeded = readTrackingRefs(repository.capture(trackingRefsArgs()));
    writeIsolatedGitDir(gitDir, objects, objectFormat, seeded);
    return { objectFormat, seeded };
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
    symlinkSync(objects, join(gitDir, 'objects'), process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Ends every tracking ref this fetch changed (fetched differs from seeded, including absent on either
 * side) at the fetched value, or absent for a pruned ref, or throws; a value another writer left on
 * such a ref is never kept, even a descendant of the fetched one, because it may never have existed on
 * the remote. A ref this fetch did not change is not its claim and stays exactly as the primary holds it.
 *
 * Pruned refs go first: a fetched ref may nest under a pruned one's name (`feature` replaced by `feature/x`).
 */
function reconcileTrackingRefs(
    repository: GitRunner,
    seeded: TrackingRefs,
    fetched: TrackingRefs,
    objectFormat: 'sha1' | 'sha256'
): void {
    const names = Array.from(new Set([...seeded.keys(), ...fetched.keys()])).filter(
        (name) => seeded.get(name) !== fetched.get(name)
    );
    const pruned = names.filter((name) => !fetched.has(name));
    const kept = names.filter((name) => fetched.has(name));
    for (const name of [...pruned, ...kept]) {
        reconcileTrackingRef(repository, name, fetched.get(name), seeded.get(name), objectFormat);
    }
}

const MAX_MOVED_REF_ATTEMPTS = 5;

/**
 * Each write is a compare-and-swap against the value last read. When it fails and the ref has moved,
 * the swap is retried against the value now there. A failure that leaves the ref unchanged (a held
 * lock, a name that collides with another ref, I/O) is not a race and propagates, as does a ref that
 * keeps moving past the attempt bound.
 */
function reconcileTrackingRef(
    repository: GitRunner,
    name: string,
    target: string | undefined,
    initial: string | undefined,
    objectFormat: 'sha1' | 'sha256'
): void {
    let current = initial;
    for (let attempt = 1; current !== target; attempt += 1) {
        try {
            repository.run(updateRefArgs(name, target, current, objectFormat));
            return;
        } catch (error) {
            const moved = readTrackingRef(repository, name);
            if (moved === current || attempt >= MAX_MOVED_REF_ATTEMPTS) {
                throw error;
            }
            current = moved;
        }
    }
}

function updateRefArgs(
    name: string,
    target: string | undefined,
    current: string | undefined,
    objectFormat: 'sha1' | 'sha256'
): string[] {
    if (target === undefined) {
        return ['update-ref', '--no-deref', '-d', name, current ?? ''];
    }
    return ['update-ref', '--no-deref', name, target, current ?? '0'.repeat(objectFormat === 'sha1' ? 40 : 64)];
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
