import { spawnSync } from 'node:child_process';

const COMMIT_GRAPH_REFRESH_TIMEOUT_MS = 120_000;

export function trustedDeliveryGitEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return {
        ...parent,
        GIT_NO_REPLACE_OBJECTS: '1',
    };
}

/**
 * Refreshes the commit-graph in the primary's shared object store so later fetch connectivity
 * checks stay fast. It runs after the delivery lock is released. The default `--split` merges small
 * layers by git's size ratio and removes the commit-graph layer files it replaced, which keeps the
 * chain short; it never deletes objects, packs or refs, unlike repack, gc, or maintenance, which
 * rewrite the store every harness shares. Git's own `commit-graph-chain.lock` serializes concurrent
 * writers; a loser fails here and the caller reports it on one line. The write is bounded by
 * `timeoutMs`; a timeout surfaces as the thrown error.
 */
export function refreshCommitGraph(primaryRoot: string, timeoutMs = COMMIT_GRAPH_REFRESH_TIMEOUT_MS): void {
    const result = spawnSync('git', ['commit-graph', 'write', '--reachable', '--split', '--no-progress'], {
        cwd: primaryRoot,
        env: trustedDeliveryGitEnv(),
        encoding: 'utf8',
        shell: false,
        timeout: timeoutMs,
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(result.stderr.trim() || `git commit-graph write failed with exit ${result.status ?? 'signal'}`);
    }
}
