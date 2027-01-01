import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { AUTHOR_BOT_COMMIT_EMAIL, AUTHOR_BOT_COMMIT_NAME } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';

import type {
    CommitIdentity,
    ObjectStoreRewrites,
    PublishLanePort,
    RemoteBranchRead,
    ResolvedLane,
} from './contracts.ts';

export function resolvedBaseShas(
    comparisonHead: string,
    baseSha: string,
    stackParentHead: string | undefined
): string[] {
    const bases = [comparisonHead, baseSha];
    if (stackParentHead !== undefined) {
        bases.push(stackParentHead);
    }
    return [...new Set(bases)];
}

/**
 * Gate exactly the commits this publication adds to the remote: `remoteTip..head` when the branch
 * already exists remotely at an ancestor of head, else the same resolved base the lane subject
 * derives from, so a stack child gates its own delta rather than its parent's — always excluding
 * everything the resolved bases (origin/main and any stack parent head) reach, because base-side
 * commits a lane merged are not the lane's to author; the bases' own publications gate them. Every
 * remaining commit, merges included, must record the author App's commit name and email as both
 * author and committer — the identity lane worktrees are stamped with at open, which every commit,
 * merge, and the offered rebase in a lane writes into both fields — and the refusal names each
 * offending commit and the fields that differ. The gate reads recorded git identity, which anyone
 * holding the lane's configuration can set; it keeps lane history on the stamped identity and does
 * not prove who wrote a change. Its remedy
 * cannot rewrite base-side history: the offered rebase is gated on its root dominating every
 * excluded base, and when no such rewrite exists — as under an open parent head that does not
 * contain the main commits the lane merged, or a merged parent's pre-squash head that squash
 * semantics keep off main forever — the refusal prescribes re-creating the named commits.
 */
export function assertBotAuthoredDelta(
    lane: ResolvedLane,
    remoteRead: RemoteBranchRead,
    comparisonHead: string,
    excludedBaseShas: string[],
    headSha: string,
    port: PublishLanePort
): void {
    // The publication read the remote before this gate and already refused an unreadable listing,
    // so the read here is `present` or `absent`: a present remote tip is the delta base exactly as
    // the undefined-vs-remote-tip split always worked, and an absent branch is a first publication
    // whose delta base is the comparison head.
    const deltaBase = remoteRead.kind === 'present' ? remoteRead.sha : comparisonHead;
    const offending = port
        .commitIdentities(lane.path, deltaBase, excludedBaseShas, headSha)
        .filter((commit) => identityMismatches(commit).length > 0);
    if (offending.length === 0) {
        return;
    }
    // The rebase remedy is safe only when its root already contains every excluded base: then the
    // rewritten `comparisonHead..head` range holds no base-side commit at all (true for ordinary
    // lanes, where the root is origin/main itself, and for a parent head that already contains
    // current main). A stack child under an open parent can merge newer main commits its parent
    // head does not dominate, and a child of a merged parent retains the parent's pre-squash
    // commits that main can never reach — rebasing onto the root would re-author those base-side
    // commits as the App — so the refusal falls back to re-creating the listed commits with the
    // stamped identity.
    const offersRebase =
        remoteRead.kind === 'absent' &&
        excludedBaseShas
            .filter((sha) => sha !== comparisonHead)
            .every((sha) => port.isAncestor(sha, comparisonHead, lane.path));
    fail(authorshipRefusal(lane.branch, deltaBase, comparisonHead, offending, offersRebase));
}

/** At most this many offending commits are named one by one before the refusal counts the rest. */
const MAX_NAMED_OFFENDING_COMMITS = 8;

/** Each recorded identity field the gate compares, with the stamped value it must equal. */
const STAMPED_IDENTITY_FIELDS = [
    { field: 'authorName', label: 'author name', expected: AUTHOR_BOT_COMMIT_NAME },
    { field: 'authorEmail', label: 'author email', expected: AUTHOR_BOT_COMMIT_EMAIL },
    { field: 'committerName', label: 'committer name', expected: AUTHOR_BOT_COMMIT_NAME },
    { field: 'committerEmail', label: 'committer email', expected: AUTHOR_BOT_COMMIT_EMAIL },
] as const;

/** The fields of one commit's recorded identity that differ from the stamped one, each with the value found. */
function identityMismatches(commit: CommitIdentity): string[] {
    return STAMPED_IDENTITY_FIELDS.filter(({ field, expected }) => commit[field] !== expected).map(
        ({ field, label }) => `${label} ${displayIdentityValue(commit[field])}`
    );
}

/**
 * The refusal names each offending commit with every identity field that differs and the value it
 * carries, states the base-side exclusion, and prescribes only remedies that cannot replace history
 * the lane does not own: the rebase is rooted at the comparison base and offered exactly when the
 * remote branch holds none of the lane's commits and that base dominates every excluded one, so the
 * rewritten range carries no base-side commit; otherwise, and with a pushed lane history, the named
 * commits must be re-created. A rewrite rooted at the remote tip would replay base-side commits the
 * lane merged and re-author them as the App, so the remote tip never roots one.
 */
function authorshipRefusal(
    branch: string,
    deltaBase: string,
    comparisonHead: string,
    offending: CommitIdentity[],
    offersRebase: boolean
): string {
    const namedCommits = offending
        .slice(0, MAX_NAMED_OFFENDING_COMMITS)
        .map((commit) => `${commit.sha} (${identityMismatches(commit).join(', ')})`);
    const more = offending.length - namedCommits.length;
    if (more > 0) {
        namedCommits.push(`+${more} more`);
    }
    const remedy = offersRebase
        ? `git rebase --rebase-merges --exec 'git commit --amend --reset-author --no-edit' ${comparisonHead}`
        : 're-create the listed offending commits with the stamped identity';
    return (
        `${branch} carries commits above ${deltaBase} whose recorded git identity is not the stamped author ` +
        `App identity; offending commits: ${namedCommits.join(', ')}. Lane commits must carry ` +
        `${AUTHOR_BOT_COMMIT_NAME} <${AUTHOR_BOT_COMMIT_EMAIL}> as both author and committer, the identity ` +
        'the lane worktree is stamped with. Commits the resolved bases (origin/main and any stack parent ' +
        "head) already reach are not the lane's to author and are excluded here. Restamp the lane with " +
        `pnpm lane:identity, then ${remedy}`
    );
}

/**
 * A graft file or replace ref lets the object store show the gate one history and the push deliver
 * another: `git log` follows the graft file even under `--no-replace-objects`, and replace refs are
 * disabled for the gate's read alone, so their presence still splits every other view. Publication
 * stays refused while either exists; no read the store can contradict decides a push.
 */
export function objectStoreRewritesRefusal(branch: string, rewrites: ObjectStoreRewrites): string {
    const grafts = rewrites.graftsFile ?? 'none';
    return (
        `refusing publish: ${branch}'s repository carries object-store rewrites that split what a ` +
        `traversal reads from what a push delivers — info/grafts: ${grafts}, refs/replace/* refs: ` +
        `${rewrites.replaceRefs}. The authorship gate's read cannot trust an object store that carries ` +
        'them: git log follows the graft file even with --no-replace-objects, and the replace-refs ' +
        "disable applies to that read alone, so every other view — the remote's included — still honors " +
        'them. Delete the graft file or drop the replace refs (git replace -d <sha>), then publish again'
    );
}

/** An empty identity field renders readably; a bare label in the refusal would name nothing. */
function displayIdentityValue(value: string): string {
    return value === '' ? '(empty)' : value;
}

/**
 * The pull-request title is squash-merged onto `main`, so the opening write has to name the lane's
 * work. Later publishes leave that title unless explicitly corrected: a follow-up commit must not
 * retitle the pull request, and merging `origin/main` in leaves HEAD a merge commit that must not
 * either. This walk still picks
 * the opening title and still refuses a lane whose own commits are only merges.
 * The range and resolved-base exclusions match the authorship gate: a landed parent's retained
 * pre-squash commits are inherited history even though main cannot reach them.
 */
export function laneSubjectArgs(baseSha: string, headSha: string, excludedBaseShas: string[]): string[] {
    return [
        '--no-replace-objects',
        'log',
        '-1',
        '--format=%s',
        '--no-merges',
        `${baseSha}..${headSha}`,
        ...excludedBaseShas.map((sha) => `^${sha}`),
    ];
}

/**
 * The authorship gate's read: every commit, merges included, between the delta base and the head,
 * excluding everything the resolved bases reach — base-side commits are not the lane's to author,
 * and the bases' own publications gate them. `--no-replace-objects` leads the argv because `git
 * log` honors `refs/replace/*` while `git push` packs the original objects, so a read that honors
 * replacements could pass a bot-authored clone while the remote receives the human original.
 */
function commitIdentityArgs(deltaBaseSha: string, excludedBaseShas: string[], headSha: string): string[] {
    return [
        '--no-replace-objects',
        'log',
        '--format=%h%x00%an%x00%ae%x00%cn%x00%ce',
        `${deltaBaseSha}..${headSha}`,
        ...excludedBaseShas.map((sha) => `^${sha}`),
    ];
}

export function readCommitIdentities(
    lane: string,
    deltaBaseSha: string,
    excludedBaseShas: string[],
    headSha: string,
    capture: (args: string[], cwd: string) => string
): CommitIdentity[] {
    return parseCommitIdentities(capture(commitIdentityArgs(deltaBaseSha, excludedBaseShas, headSha), lane));
}

const COMMIT_IDENTITY_FIELD_COUNT = 5;

const ABBREVIATED_SHA_PATTERN = /^[0-9a-f]{4,64}$/;

/**
 * Fields are NUL-separated because a commit header can carry neither NUL nor a newline, so no name
 * or email can forge a field or record boundary. Every record ends in one newline; the parse
 * splits off only that terminator, so a genuinely empty field survives as an offending value, and
 * any record that is not exactly a sha plus four fields refuses rather than being skipped.
 */
export function parseCommitIdentities(output: string): CommitIdentity[] {
    if (output === '') {
        return [];
    }
    if (!output.endsWith('\n')) {
        fail('authorship gate read a malformed commit identity record: missing record terminator');
    }
    return output
        .slice(0, -1)
        .split('\n')
        .map((record) => {
            const fields = record.split('\0');
            const [sha, authorName, authorEmail, committerName, committerEmail] = fields;
            if (
                fields.length !== COMMIT_IDENTITY_FIELD_COUNT ||
                sha === undefined ||
                !ABBREVIATED_SHA_PATTERN.test(sha) ||
                authorName === undefined ||
                authorEmail === undefined ||
                committerName === undefined ||
                committerEmail === undefined
            ) {
                fail(`authorship gate read a malformed commit identity record: ${JSON.stringify(record)}`);
            }
            return { sha, authorName, authorEmail, committerName, committerEmail };
        });
}

/**
 * Resolved from inside the lane, not the invoking checkout: a linked worktree's git dir is
 * per-worktree, while the grafts file and replace refs live in the shared common dir.
 */
function gitCommonDirArgs(): string[] {
    return ['rev-parse', '--git-common-dir'];
}

/** `for-each-ref` lists the replace refs that only the gate's own read disables. */
function replaceRefsArgs(): string[] {
    return ['for-each-ref', '--format=%(refname)', 'refs/replace/'];
}

/** An empty capture names zero refs; every remaining line is one `refs/replace/*` ref. */
function countReplaceRefs(rows: string): number {
    return rows === '' ? 0 : rows.split('\n').length;
}

/**
 * Reads the lane's object-store rewrites: the common dir's grafts file, present or not, and the
 * replace-ref count. A relative common-dir answer is resolved against the lane, the one directory
 * the answer is relative to.
 */
export function readObjectStoreRewrites(
    lane: string,
    capture: (args: string[], cwd: string) => string
): ObjectStoreRewrites {
    const commonDir = capture(gitCommonDirArgs(), lane);
    const graftsPath = join(isAbsolute(commonDir) ? commonDir : resolve(lane, commonDir), 'info', 'grafts');
    return {
        graftsFile: existsSync(graftsPath) ? graftsPath : undefined,
        replaceRefs: countReplaceRefs(capture(replaceRefsArgs(), lane)),
    };
}
