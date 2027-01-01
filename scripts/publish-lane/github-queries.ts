import { spawnSync } from 'node:child_process';

import { parseJson, REQUIRED_REPOSITORY, tokenFreeGitEnv } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';
import { withGhChildLocation } from '../tokenBearingChildPlacement.ts';

import type { ExistingPullRequest, OpenPullRequestRow } from './contracts.ts';

/**
 * `git merge-tree --write-tree --name-only` writes the merged tree's object id, then one line per
 * conflicted path, then a blank line before its human-readable conflict commentary. Only the path
 * block names conflicts; the commentary repeats them with explanations, so the parse stops at the
 * blank separator.
 */
export function conflictingPathsFromMergeTree(output: string): string[] {
    const names: string[] = [];
    for (const line of output.split('\n').slice(1)) {
        if (line === '') {
            return names;
        }
        names.push(line);
    }
    return names;
}

/**
 * Finds one branch's tip in a `git ls-remote --heads` listing (`<sha>\t<refname>` per line), or
 * `undefined` when the listing carries no entry for it. An entirely empty listing is not this
 * function's concern: the caller treats that separately as an unreadable remote.
 */
export function lsRemoteHeadSha(listing: string, branch: string): string | undefined {
    const ref = `refs/heads/${branch}`;
    for (const line of listing.split('\n')) {
        const [sha, name] = line.split(/\s+/);
        if (name === ref && sha !== undefined && sha !== '') {
            return sha;
        }
    }
    return undefined;
}

export function isAncestorCommit(
    lane: string,
    ancestorSha: string,
    descendantSha: string,
    env?: NodeJS.ProcessEnv,
    gitCommand: string = 'git'
): boolean {
    const result = spawnSync(gitCommand, ['merge-base', '--is-ancestor', ancestorSha, descendantSha], {
        cwd: lane,
        env: tokenFreeGitEnv(env ?? process.env),
        encoding: 'utf8',
        shell: false,
    });
    if (result.status === 0) {
        return true;
    }
    if (result.status === 1) {
        return false;
    }
    throw new Error(result.stderr.trim() || 'git merge-base --is-ancestor failed');
}

const ISSUE_NOT_FOUND_PATTERN = /HTTP 404|Not Found|Could not resolve to an? Issue/i;

/**
 * The REST issues endpoint resolves pull-request numbers too, and answers with the same `number`.
 * Only the `pull_request` key tells the two apart, so the lookup has to ask for it: without it a
 * pull-request number passes the existence gate and lands `Closes #<pr>` in the body.
 */
export const ISSUE_LOOKUP_JQ = '{number: .number, isPullRequest: (has("pull_request"))}';

type IssueLookup = { number?: number; isPullRequest?: boolean };

export function issueLookupArgs(issue: number): string[] {
    return ['api', `repos/${REQUIRED_REPOSITORY}/issues/${issue}`, '--jq', ISSUE_LOOKUP_JQ];
}

/** Asks GitHub whether the issue exists; a missing issue is an answer, any other failure throws. */
export function lookupIssueExists(gh: string, issue: number, cwd: string, env: NodeJS.ProcessEnv): boolean {
    const args = issueLookupArgs(issue);
    const result = withGhChildLocation(gh, args, cwd, env, (location) =>
        spawnSync(gh, args, { cwd: location.cwd, env: location.env, encoding: 'utf8', shell: false })
    );
    if (result.error !== undefined) {
        throw result.error;
    }
    return issueExistsFromLookup(issue, result);
}

export function issueExistsFromLookup(
    issue: number,
    result: { status: number | null; stdout: string; stderr: string }
): boolean {
    if (result.status === 0) {
        const lookup = parseJson<IssueLookup>(result.stdout, `issue #${issue} lookup`);
        if (lookup.isPullRequest === true) {
            fail(`#${issue} in ${REQUIRED_REPOSITORY} is a pull request, not an issue; pass the issue it closes`);
        }
        return lookup.number === issue;
    }
    const stderr = result.stderr.trim();
    if (ISSUE_NOT_FOUND_PATTERN.test(stderr)) {
        return false;
    }
    throw new Error(stderr || `cannot prove issue #${issue} exists in ${REQUIRED_REPOSITORY}`);
}

export function existingOpenPullRequestArgs(branch: string): string[] {
    return [
        'pr',
        'list',
        '--repo',
        REQUIRED_REPOSITORY,
        '--head',
        branch,
        '--state',
        'open',
        '--json',
        'number,headRefName,isCrossRepository,title,body,baseRefName,headRefOid',
    ];
}

export function updatePullRequestArgs(number: number, body: string, title?: string): string[] {
    const args = ['pr', 'edit', String(number), '--repo', REQUIRED_REPOSITORY, '--body', body];
    if (title !== undefined) {
        args.push('--title', title);
    }
    return args;
}

export function issueTrackerMetadataArgs(issue: number): string[] {
    return ['issue', 'view', String(issue), '--repo', REQUIRED_REPOSITORY, '--json', 'labels,milestone'];
}

export function openMilestoneTitlesArgs(): string[] {
    return ['api', `repos/${REQUIRED_REPOSITORY}/milestones?state=open`];
}

export function pullRequestMetadataArgs(number: number): string[] {
    return ['pr', 'view', String(number), '--repo', REQUIRED_REPOSITORY, '--json', 'labels,milestone'];
}

export const PROJECT_LIST_LIMIT = 1000;

export function projectListArgs(owner: string): string[] {
    return ['project', 'list', '--owner', owner, '--format', 'json', '--limit', String(PROJECT_LIST_LIMIT), '--closed'];
}

export function pullRequestProjectItemsArgs(number: number): string[] {
    return ['pr', 'view', String(number), '--repo', REQUIRED_REPOSITORY, '--json', 'projectItems'];
}

export function pullRequestMergeabilityArgs(number: number): string[] {
    return ['pr', 'view', String(number), '--repo', REQUIRED_REPOSITORY, '--json', 'mergeable'];
}

/**
 * `--head` narrows the request server-side, but proves nothing about *how* it narrows: `gh` does not
 * document whether it matches the branch exactly or as a prefix, and `--repo` scopes the base
 * repository, not the head repository, so a same-named branch on a fork could satisfy it too. This
 * result gates whether an off-convention, author-locked worktree may push (`resolveLegacyCandidate`'s
 * `hasOpenPullRequest`), so the match has to be proven client-side instead of trusted from the
 * server-side filter: only a row whose `headRefName` is exactly `branch` and whose `isCrossRepository`
 * is `false` counts. This also gates the ordinary update-vs-create path for conforming lanes, where a
 * `lane:publish` push always targets the same repository under the exact `<type>/<issue>/<slug>`
 * branch name, so the tightened match changes nothing there — except to keep a fork's body out of
 * the relationship a flagless update carries forward.
 */
export function matchingOpenPullRequest(rows: OpenPullRequestRow[], branch: string): ExistingPullRequest | undefined {
    const matches = rows.filter((row) => row.headRefName === branch && row.isCrossRepository === false);
    if (matches.length > 1) {
        fail(`branch ${branch} has more than one open pull request`);
    }
    return matches[0];
}
