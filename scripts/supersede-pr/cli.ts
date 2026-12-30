import { realpathSync } from 'node:fs';

import {
    AUTHOR_BOT_NODE_ID,
    assertRequiredRepository,
    assertTrustedExecutingBlob,
    assertTrustedImportClosure,
    authenticateRole,
    isAuthorBotNodeId,
    originMainBlob,
    resolvePrimaryRoot,
    spawnCapture,
} from '../githubAppIdentity.ts';
import { fail, TRUSTED_PRIMARY_ROOT_ENV, TRUSTED_ORIGIN_COMMIT_ENV } from '../prContract.ts';
import { shellPort } from '../supersedePullRequestGh.ts';
import { parseSupersedeInvocationArgs, type SupersedePullRequestArgs } from '../supersedeStaleLineageRecovery.ts';
import { snapshotImportSpecifiers } from '../trusted-github/import-scan.ts';

import { readFindingLineageFile } from './lineage.ts';
import { serializedSupersedePullRequest } from './operation.ts';
import { inspectNativeParentCompletion } from './stacked-proof.ts';

const usage =
    'usage: pnpm pr:supersede <old-pr-number> --head <40-hex-sha> --replacement <merged-pr-number> [--superseded-parent <closed-pr-number> [--parent-replacement <merged-parent-replacement-pr-number>]] --lineage <path-to-json> [--recover-stale-lineage <recovered-owner-oid>]';

export function parseSupersedePullRequestArgs(args: string[]): SupersedePullRequestArgs {
    return parseSupersedeInvocationArgs(args, usage);
}

async function runParentCompletionInspection(
    input: NonNullable<SupersedePullRequestArgs['inspection']>,
    rootEntryPath: string
): Promise<number> {
    const primaryRoot = resolvePrimaryRoot();
    const boundRoot = process.env[TRUSTED_PRIMARY_ROOT_ENV];
    const sourceCommit = process.env[TRUSTED_ORIGIN_COMMIT_ENV];
    if (
        boundRoot === undefined ||
        sourceCommit === undefined ||
        !/^[0-9a-f]{40}$/.test(sourceCommit) ||
        realpathSync(process.cwd()) !== realpathSync(primaryRoot) ||
        realpathSync(boundRoot) !== realpathSync(primaryRoot)
    ) {
        fail('parent inspection requires the protected primary launcher');
    }
    const source = originMainBlob('scripts/supersedePullRequest.ts', primaryRoot, undefined, 'git', sourceCommit);
    if (source === undefined) {
        fail('parent inspection source is unavailable');
    }
    assertTrustedExecutingBlob('scripts/supersedePullRequest.ts', rootEntryPath, source, undefined, sourceCommit);
    assertTrustedImportClosure(rootEntryPath, primaryRoot, snapshotImportSpecifiers, undefined, sourceCommit);
    const auth = await authenticateRole({ primaryRoot, role: 'author' });
    try {
        if (!isAuthorBotNodeId(auth.minted.actorNodeId)) {
            fail('parent inspection requires the immutable author actor');
        }
        const port = shellPort(auth.session, primaryRoot);
        const proof = inspectNativeParentCompletion(
            { ...input, sourceCommit },
            {
                inspect: port.inspect,
                inspectReviewThreads: port.inspectReviewThreads,
                assertCurrentPullRequest: port.assertCurrentPullRequest,
            }
        );
        process.stdout.write(`${proof}\n`);
        return 0;
    } finally {
        auth.session.dispose();
    }
}

export async function runSupersedePullRequestCliAtEntry(args: string[], rootEntryPath: string): Promise<number> {
    const parsed = parseSupersedePullRequestArgs(args);
    if (parsed.help) {
        console.log(`Usage: ${usage.slice('usage: '.length)}`);
        return 0;
    }
    if (parsed.inspection !== undefined) {
        return runParentCompletionInspection(parsed.inspection, rootEntryPath);
    }
    if (
        parsed.oldNumber === undefined ||
        parsed.head === undefined ||
        parsed.replacementNumber === undefined ||
        parsed.lineagePath === undefined
    ) {
        fail(usage);
    }
    const cwd = process.cwd();
    assertTrustedExecutingBlob(
        'scripts/supersedePullRequest.ts',
        rootEntryPath,
        originMainBlob('scripts/supersedePullRequest.ts', cwd)
    );
    assertTrustedImportClosure(rootEntryPath, cwd, snapshotImportSpecifiers);
    const primaryRoot = resolvePrimaryRoot();
    const auth = await authenticateRole({ primaryRoot, role: 'author' });
    try {
        if (!isAuthorBotNodeId(auth.minted.actorNodeId)) {
            fail(`minted actor ${auth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
        }
        assertRequiredRepository(
            spawnCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
                env: auth.session.env,
                cwd: primaryRoot,
            })
        );
        const lineage = readFindingLineageFile(parsed.lineagePath);
        await serializedSupersedePullRequest(primaryRoot, {
            oldNumber: parsed.oldNumber,
            expectedHead: parsed.head,
            replacementNumber: parsed.replacementNumber,
            supersededParentNumber: parsed.supersededParentNumber,
            parentReplacementNumber: parsed.parentReplacementNumber,
            lineage,
            authorNodeId: auth.minted.actorNodeId,
            port: shellPort(auth.session),
            recoverStaleLineageOwner: parsed.recoverStaleLineageOwner,
        });
        return 0;
    } finally {
        auth.session.dispose();
    }
}
