import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalJson } from './canonicalRecord.ts';
import { activeClaimTokens, isValidClaimToken, readSettledTimeline, type Gh } from './claimTrackerIssue.ts';
import {
    REQUIRED_REPOSITORY,
    assertTrustedExecutingBlob,
    authenticateOrchestratorSession,
    githubAuthorizationGitEnv,
    originMainBlob,
    spawnCapture,
} from './githubAppIdentity.ts';
import { readIssueNativeState } from './issueStatus.ts';
import {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    fail,
} from './prContract.ts';
import { withRepositoryTrackerMutationLease } from './reconcileTrackerIssue.ts';
import { resumeLocal, type ResumeRequest, type ResumeRuntime } from './resumeUnpublishedLaneLocal.ts';

export const RESUME_USAGE =
    'usage: pnpm lane:resume <issue> --claim <uuid> --from <absent-source-path> --expected-head <full-sha> --lane <exact-fresh-path>';

function parseRequest(args: string[]): ResumeRequest {
    const issue = Number(args[0]);
    if (!Number.isSafeInteger(issue) || issue <= 0 || String(issue) !== args[0] || args.length !== 9) {
        return fail(RESUME_USAGE);
    }
    const flags = new Map<string, string>();
    for (let index = 1; index < args.length; index += 2) {
        const key = args[index];
        const value = args[index + 1];
        if (
            key === undefined ||
            value === undefined ||
            !['--claim', '--from', '--expected-head', '--lane'].includes(key) ||
            flags.has(key)
        ) {
            return fail(RESUME_USAGE);
        }
        flags.set(key, value);
    }
    return requestFromFlags(issue, flags);
}

function requestFromFlags(issue: number, flags: Map<string, string>): ResumeRequest {
    const claim = flags.get('--claim');
    const from = flags.get('--from');
    const expectedHead = flags.get('--expected-head');
    const lane = flags.get('--lane');
    if (
        claim === undefined ||
        !isValidClaimToken(claim) ||
        expectedHead === undefined ||
        !/^[0-9a-f]{40}$/.test(expectedHead) ||
        from === undefined ||
        lane === undefined ||
        !isAbsolute(from) ||
        !isAbsolute(lane) ||
        /[\p{Cc}\p{Zl}\p{Zp}]/u.test(from + lane)
    ) {
        return fail(RESUME_USAGE);
    }
    return { issue, claim, from, expectedHead, lane };
}

function runtimeBinding(): ResumeRuntime {
    const primaryRoot = process.env[TRUSTED_PRIMARY_ROOT_ENV];
    const commonDir = process.env[TRUSTED_COMMON_DIR_ENV];
    const gitPath = process.env[TRUSTED_GIT_PATH_ENV];
    const ghPath = process.env[TRUSTED_GH_PATH_ENV];
    const originCommit = process.env[TRUSTED_ORIGIN_COMMIT_ENV];
    if (
        primaryRoot === undefined ||
        commonDir === undefined ||
        gitPath === undefined ||
        ghPath === undefined ||
        originCommit === undefined ||
        ![primaryRoot, commonDir, gitPath, ghPath].every(isAbsolute) ||
        !/^[0-9a-f]{40}$/.test(originCommit)
    ) {
        return fail('lane:resume must run through the protected primary checkout launcher');
    }
    if (
        realpathSync(process.cwd()) !== primaryRoot ||
        realpathSync(primaryRoot) !== primaryRoot ||
        realpathSync(commonDir) !== commonDir
    ) {
        fail('lane:resume requires the protected primary checkout and canonical repository binding');
    }
    const executingFile = fileURLToPath(import.meta.url);
    assertTrustedExecutingBlob(
        'scripts/resumeUnpublishedLane.ts',
        executingFile,
        originMainBlob(
            'scripts/resumeUnpublishedLane.ts',
            primaryRoot,
            githubAuthorizationGitEnv(),
            gitPath,
            originCommit
        ),
        readFileSync(executingFile, 'utf8')
    );
    return { primaryRoot, commonDir, gitPath, ghPath, originCommit };
}

function trackerProof(request: ResumeRequest, gh: Gh) {
    const state = readIssueNativeState(request.issue, gh);
    if (state.state !== 'OPEN' || state.status.kind !== 'workflow' || state.status.name !== 'In progress') {
        fail('lane:resume requires an open issue whose native status is In progress');
    }
    const timeline = readSettledTimeline(request.issue, gh);
    const claims = activeClaimTokens(timeline);
    const claim = claims[0];
    if (claims.length !== 1 || claim === undefined || claim.token !== request.claim) {
        return fail('lane:resume requires exactly the current active incumbent claim');
    }
    return {
        issueId: state.issueId,
        statusId: state.status.id,
        commentId: claim.commentId,
        token: claim.token,
        version: claim.version,
    };
}

function isRemotePage(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function pages(raw: string): unknown[] {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isRemotePage)) {
        return fail('lane:resume remote history is incomplete or malformed');
    }
    return parsed.flat();
}

function assertUnpublished(branch: string, gh: Gh): void {
    const refs = pages(
        gh([
            'api',
            '--method',
            'GET',
            '--paginate',
            '--slurp',
            `repos/${REQUIRED_REPOSITORY}/git/matching-refs/heads/${encodeURIComponent(branch)}`,
        ])
    );
    for (const ref of refs) {
        if (typeof ref !== 'object' || ref === null || !('ref' in ref) || typeof ref.ref !== 'string') {
            fail('lane:resume returned malformed remote ref evidence');
        }
        if (ref.ref === `refs/heads/${branch}`) {
            fail('lane:resume refuses a published source or destination branch');
        }
    }
    const history = pages(
        gh([
            'api',
            '--method',
            'GET',
            '--paginate',
            '--slurp',
            `repos/${REQUIRED_REPOSITORY}/pulls?state=all&head=${encodeURIComponent(`jcosta33:${branch}`)}&per_page=100`,
        ])
    );
    if (history.length > 0) {
        fail('lane:resume refuses a branch with pull request history; preserve existing custody');
    }
}

export function runResumeUnpublishedLaneCli(args: string[]): Promise<number> {
    return new Promise((resolve) => {
        resolve(resumeUnpublishedLaneFromCli(args));
    });
}

function resumeUnpublishedLaneFromCli(args: string[]): number {
    if (args.length === 1 && args[0] === '--help') {
        console.log(RESUME_USAGE.replace('usage:', 'Usage:'));
        return 0;
    }
    const request = parseRequest(args);
    const runtime = runtimeBinding();
    const local = resumeLocal(runtime);
    const auth = authenticateOrchestratorSession({
        capture: (_command, ghArgs, options) => spawnCapture(runtime.ghPath, ghArgs, options),
    });
    try {
        const gh: Gh = (ghArgs) =>
            spawnCapture(runtime.ghPath, ghArgs, { cwd: runtime.primaryRoot, env: auth.session.env });
        withRepositoryTrackerMutationLease(runtime.primaryRoot, () => {
            const observe = () => {
                const lanes = local.observe(request);
                assertUnpublished(lanes.source.branch, gh);
                assertUnpublished(lanes.destination.branch, gh);
                return {
                    version: 1,
                    repository: REQUIRED_REPOSITORY,
                    sourcePin: runtime.originCommit,
                    issue: request.issue,
                    tracker: trackerProof(request, gh),
                    ...lanes,
                };
            };
            const before = observe();
            if (canonicalJson(observe()) !== canonicalJson(before)) {
                fail('lane:resume custody changed before admission; nothing admitted');
            }
            const commentId = before.tracker.commentId;
            const receipt = local.admit(request.issue, commentId, before);
            let after: ReturnType<typeof observe>;
            try {
                after = observe();
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                fail(`lane:resume readback failed; preserve ${receipt.path}; admission is unconfirmed: ${detail}`);
            }
            if (canonicalJson(after) !== canonicalJson(before)) {
                fail(
                    `lane:resume readback changed after receipt creation; preserve ${receipt.path}; admission is unconfirmed`
                );
            }
            const outcome = receipt.replay ? 'replayed' : 'admitted';
            console.log(`lane:resume ${outcome} issue #${request.issue} under claim comment ${commentId}`);
            console.log(`private receipt: ${receipt.path}`);
            console.log('Admission only: no patch, index, branch, registration, claim or remote state was changed.');
            console.log(request.lane);
        });
        return 0;
    } finally {
        auth.session.dispose();
    }
}
