import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { expect } from 'vitest';

import { canonicalJson } from '../../canonicalRecord.ts';
import { renderConfirmationReply } from '../../confirmReviewRepairs.ts';
import { renderReviewRepairReply, type ReviewRepairRecord } from '../../reviewRepair.ts';
import {
    BOOTSTRAP_PATH,
    trustedDependencyGraphs,
    trustedLauncherRuntimeFiles,
} from '../../trusted-github/command-closures.ts';
import { resolveTrustedExecutable } from '../../trustedGithubWriteBootstrap.ts';
import {
    launcherFixtureOrigin,
    publishLauncherOrigin,
    writeLocalLauncher,
    writeTrustedLauncherRuntime,
} from '../fixtures/trustedLauncherOrigin.ts';

export const repositoryRoot = resolve(import.meta.dirname, '../../..');

const supersessionPaths = [
    'scripts/trustedGithubWriteBootstrap.ts',
    'scripts/supersedePullRequest.ts',
    'scripts/supersede-pr/contracts.ts',
    'scripts/supersede-pr/validators.ts',
    'scripts/supersede-pr/lineage.ts',
    'scripts/supersede-pr/markers.ts',
    'scripts/supersede-pr/parent-binding.ts',
    'scripts/supersede-pr/provenance.ts',
    'scripts/supersede-pr/stacked-proof.ts',
    'scripts/supersede-pr/compensation.ts',
    'scripts/supersede-pr/operation.ts',
    'scripts/supersede-pr/cli.ts',
    'scripts/supersedePullRequestGh.ts',
    'scripts/supersedeStaleLineageRecovery.ts',
    'scripts/stackedLanes.ts',
    'scripts/laneStackForkMarkers.ts',
    'scripts/findingLineage.ts',
    'scripts/pullRequestMutationLock.ts',
    'scripts/reviewRepair.ts',
    'scripts/canonicalRecord.ts',
    'scripts/evidenceSafety.ts',
    'scripts/githubAppIdentity.ts',
    'scripts/github-app/identity-permissions.ts',
    'scripts/github-app/credentials-jwt.ts',
    'scripts/github-app/request-retry-mint.ts',
    'scripts/github-app/authorization.ts',
    'scripts/github-app/child-env.ts',
    'scripts/github-app/child-processes.ts',
    'scripts/github-app/trusted-source.ts',
    'scripts/tokenBearingChildPlacement.ts',
    'scripts/prContract.ts',
    'scripts/guardFailureReceipt.ts',
    'scripts/pr-contract/shared.ts',
    'scripts/pr-contract/lane-contract.ts',
    'scripts/pr-contract/pull-request-body.ts',
    'scripts/pr-contract/publish-body.ts',
    'scripts/pr-contract/review-publication.ts',
    'scripts/pr-contract/supersession.ts',
    'scripts/pr-contract/adoption-record.ts',
    'scripts/pr-contract/adoption-ownership.ts',
    'scripts/pr-contract/adoption-operation.ts',
    ...trustedLauncherRuntimeFiles,
];
export const retirementPaths = [...supersessionPaths, 'scripts/retirePullRequest.ts', 'scripts/retirementRecord.ts'];

export type ReviewMutationCommand = 'review:repair' | 'review:confirm';

/** The package, snapshot, coordinator and default process fence are real; authentication refuses. */
export function withNativeReviewMutation(
    command: ReviewMutationCommand,
    run: (root: string, bin: string, env: NodeJS.ProcessEnv) => void,
    unfenced = false
): void {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-native-review-mutation-'));
    const bin = join(root, 'bin');
    const gitPath = resolveTrustedExecutable('git');
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TRACE2_EVENT: '0',
    };
    for (const key of Object.keys(env)) {
        if (key.startsWith('SOURDAW_TRUSTED_')) {
            delete env[key];
        }
    }
    const git = (...args: string[]) => {
        const result = spawnSync(gitPath, args, { cwd: root, env, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
    };
    try {
        mkdirSync(bin);
        mkdirSync(join(root, 'scripts'));
        symlinkSync(gitPath, join(bin, 'git'));
        symlinkSync(gitPath, join(bin, 'git.exe'));
        symlinkSync(resolveTrustedExecutable('ps'), join(bin, 'ps'));
        for (const name of ['gh', 'gh.exe', 'powershell.exe']) {
            writeFileSync(join(bin, name), '#!/bin/sh\nexit 97\n');
            chmodSync(join(bin, name), 0o700);
        }
        env.PATH = [bin, dirname(process.execPath)].join(delimiter);
        for (const path of trustedDependencyGraphs[command]) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
        }
        writeLocalLauncher(join(root, BOOTSTRAP_PATH), launcherFixtureOrigin(root));
        writeTrustedLauncherRuntime(root);
        const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
        writeFileSync(
            join(root, 'package.json'),
            JSON.stringify({
                type: 'module',
                scripts: { [command]: manifest.scripts[command] },
            })
        );
        if (unfenced) {
            const path = join(root, 'scripts/trustedGithubWriteBootstrap.ts');
            const source = readFileSync(path, 'utf8');
            const fence = `command === '${command}' ||`;
            expect(source).toContain(fence);
            writeFileSync(path, source.replace(fence, ''));
        }
        const authorizationPath = join(root, 'scripts/github-app/authorization.ts');
        const authorization = readFileSync(authorizationPath, 'utf8');
        const authDeclaration = 'export async function authenticateRole(';
        expect(authorization).toContain(authDeclaration);
        writeFileSync(
            authorizationPath,
            `import { spawnSync } from 'node:child_process';
            import { writeFileSync } from 'node:fs';
            import { join } from 'node:path';
            ${authorization.replace(authDeclaration, 'export async function unusedFixtureAuthenticateRole(')}
            export async function authenticateRole(input) {
                const git = args => {
                    const result = spawnSync(process.env.SOURDAW_TRUSTED_GIT_PATH, args,
                        { cwd: input.primaryRoot, env: process.env, encoding: 'utf8' });
                    if (result.status !== 0) throw new Error(result.stderr);
                    return result.stdout.trim();
                };
                const oid = git(['rev-parse', '--verify', 'refs/sourdaw/delivery/pr-2244']);
                const owner = JSON.parse(git(['cat-file', 'blob', oid]));
                writeFileSync(join(input.primaryRoot, 'admitted.json'), JSON.stringify({
                    pid: process.pid, role: input.role, owner,
                    psPath: process.env.SOURDAW_TRUSTED_PS_PATH,
                    powershellPath: process.env.SOURDAW_TRUSTED_POWERSHELL_PATH,
                }));
                throw new Error('controlled authentication refusal after review mutation owner acquisition');
            }
        `
        );
        git('init', '--initial-branch=main');
        git('add', '.');
        git(
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            '-c',
            'core.hooksPath=/dev/null',
            'commit',
            '-qm',
            'fixture'
        );
        git('remote', 'add', 'origin', root);
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        publishLauncherOrigin((args) => git(...args), launcherFixtureOrigin(root));
        run(root, bin, env);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

export function invokeNativeReviewMutation(root: string, env: NodeJS.ProcessEnv, command: ReviewMutationCommand) {
    const args = ['--run', command, '--', '2244', '--head', 'a'.repeat(40)];
    if (command === 'review:repair') {
        args.push('--thread', 'PRRT_fixture', '--commit', 'b'.repeat(40), '--summary', 'Bound repair.');
    }
    return spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' });
}

/** Only credential and remote-PR ports are controlled; the native launcher, CLI and lock are real. */
export function withNativeSupersession(
    run: (root: string, bin: string, env: NodeJS.ProcessEnv) => void,
    mutation?: 'direct-package' | 'unfenced-command' | 'dropped-parent-argument',
    parentProof = false,
    retirementMode?: 'admission' | 'rollback'
): void {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-native-supersession-'));
    const bin = join(root, 'bin');
    const gitPath = resolveTrustedExecutable('git');
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TRACE2_EVENT: '0',
    };
    for (const key of Object.keys(env)) {
        if (key.startsWith('SOURDAW_TRUSTED_')) {
            delete env[key];
        }
    }
    const git = (...args: string[]) => {
        const result = spawnSync(gitPath, args, { cwd: root, env, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
    };
    try {
        mkdirSync(bin);
        mkdirSync(join(root, 'scripts'));
        symlinkSync(gitPath, join(bin, 'git'));
        symlinkSync(gitPath, join(bin, 'git.exe'));
        symlinkSync(resolveTrustedExecutable('ps'), join(bin, 'ps'));
        for (const name of ['gh', 'gh.exe', 'powershell.exe']) {
            writeFileSync(join(bin, name), '#!/bin/sh\nexit 97\n');
            chmodSync(join(bin, name), 0o700);
        }
        env.PATH = [bin, dirname(process.execPath)].join(delimiter);
        for (const path of retirementMode === undefined ? supersessionPaths : retirementPaths) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
        }
        writeLocalLauncher(join(root, BOOTSTRAP_PATH), launcherFixtureOrigin(root));
        writeTrustedLauncherRuntime(root);
        const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
        writeFileSync(
            join(root, 'package.json'),
            JSON.stringify({
                type: 'module',
                scripts: {
                    'pr:supersede':
                        mutation === 'direct-package'
                            ? 'node scripts/supersedePullRequest.ts'
                            : manifest.scripts['pr:supersede'],
                    'pr:retire':
                        mutation === 'direct-package'
                            ? 'node scripts/retirePullRequest.ts'
                            : manifest.scripts['pr:retire'],
                },
            })
        );
        if (mutation === 'unfenced-command') {
            const path = join(root, 'scripts/trustedGithubWriteBootstrap.ts');
            const source = readFileSync(path, 'utf8');
            const fence = retirementMode === undefined ? "command === 'pr:supersede' ||" : "command === 'pr:retire' ||";
            expect(source).toContain(fence);
            writeFileSync(path, source.replace(fence, ''));
        }
        if (mutation === 'dropped-parent-argument') {
            const path = join(root, 'scripts/supersede-pr/cli.ts');
            const source = readFileSync(path, 'utf8');
            const forwarding = 'supersededParentNumber: parsed.supersededParentNumber,';
            expect(source).toContain(forwarding);
            writeFileSync(path, source.replace(forwarding, ''));
        }
        writeFileSync(
            join(root, 'lineage.json'),
            JSON.stringify({
                format: 'lineage-v1',
                oldPr: 2244,
                replacementPr: 2246,
                entries: [],
            })
        );
        writeFileSync(
            join(root, 'scripts/githubAppIdentity.ts'),
            `
            export const AUTHOR_BOT_NODE_ID = 'BOT_fixture_author';
            export const AUTHOR_BOT_COMMIT_NAME = 'Fixture';
            export const AUTHOR_BOT_COMMIT_EMAIL = 'fixture@example.invalid';
            export const REQUIRED_REPOSITORY = 'fixture/repository';
            export const REQUIRED_BASE_BRANCH = 'main';
            export const isAuthorBotNodeId = value => value === AUTHOR_BOT_NODE_ID;
            export const assertTrustedExecutingBlob = () => undefined;
            export const assertTrustedImportClosure = () => undefined;
            export const originMainBlob = () => 'controlled-source-port';
            export const resolvePrimaryRoot = () => process.cwd();
            export const assertRequiredRepository = value => {
                if (value !== REQUIRED_REPOSITORY) throw new Error('wrong repository');
            };
            export function githubAuthorizationGitEnv() {
                throw new Error('unexpected Git authorization environment request in native closure fixture');
            }
            export const spawnCapture = () => REQUIRED_REPOSITORY;
            export async function authenticateRole() {
                return { minted: { actorNodeId: AUTHOR_BOT_NODE_ID },
                    session: { env: process.env, dispose() {} } };
            }
        `
        );
        writeFileSync(
            join(root, 'scripts/supersedePullRequestGh.ts'),
            `
            import { writeFileSync } from 'node:fs';
            import { join } from 'node:path';
            import { pullRequestMutationLockRef, readPullRequestMutationLockOid, readPullRequestMutationLockOwner }
                from './pullRequestMutationLock.ts';
            export const commentClientMutationId = (number, body) => 'supersede-comment:' + number + ':' + body;
            export const isDecimalId = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
            export function shellPort() {
                const parentProof = ${parentProof};
                const recordRead = number => {
                    const root = process.cwd();
                    const oid = readPullRequestMutationLockOid(root, pullRequestMutationLockRef(2244), 2244);
                    const owner = readPullRequestMutationLockOwner(root, oid, 2244);
                    writeFileSync(join(root, 'admitted.json'), JSON.stringify({
                        pid: process.pid, ownerFence: owner.ownerFence, psPath: process.env.SOURDAW_TRUSTED_PS_PATH,
                        powershellPath: process.env.SOURDAW_TRUSTED_POWERSHELL_PATH,
                        inspectedNumber: number, ownerNumber: owner.number, mutation: owner.mutation,
                    }));
                    if (!parentProof) throw new Error('controlled refusal before remote mutation');
                };
                const inspect = number => {
                    recordRead(number);
                    if (number === 2245) throw new Error('controlled parent proof read before remote mutation');
                    return {
                        number, repository: 'fixture/repository', comments: [],
                        head: 'a'.repeat(40), headRefName: 'fix/fixture-child', headRepository: 'fixture/repository',
                        state: number === 2244 ? 'OPEN' : 'MERGED',
                        base: number === 2244 ? 'fix/fixture-parent' : 'main',
                        merged: number !== 2244, closedAt: null,
                    };
                };
                return { inspect, inspectReviewThreads: number => { recordRead(number); return []; } };
            }
        `
        );
        if (retirementMode !== undefined) {
            writeNativeRetirementPorts(root, retirementMode);
        }
        git('init', '--initial-branch=main');
        git('add', '.');
        git(
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            '-c',
            'core.hooksPath=/dev/null',
            'commit',
            '-qm',
            'fixture'
        );
        git('remote', 'add', 'origin', root);
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        publishLauncherOrigin((args) => git(...args), launcherFixtureOrigin(root));
        run(root, bin, env);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

export function invokeNativeSupersession(root: string, env: NodeJS.ProcessEnv, supersededParent = false) {
    const args = ['--run', 'pr:supersede', '--', '2244', '--head', 'a'.repeat(40), '--replacement', '2246'];
    if (supersededParent) {
        args.push('--superseded-parent', '2245');
    }
    args.push('--lineage', join(root, 'lineage.json'));
    return spawnSync(process.execPath, args, {
        cwd: root,
        env,
        encoding: 'utf8',
    });
}

function writeNativeRetirementPorts(root: string, mode: 'admission' | 'rollback'): void {
    const head = 'a'.repeat(40);
    const body = 'One attested blocking finding.';
    const repair: ReviewRepairRecord = {
        format: 'repair-v1',
        pr: 2244,
        thread: 'PRRT_fixture',
        finding: { commentId: 1001, path: 'scripts/fixture.ts', line: 1, side: 'RIGHT' },
        commit: head,
        head,
        summary: 'Corrected the finding.',
        evidence: [],
    };
    writeFileSync(
        join(root, 'retirement.json'),
        canonicalJson({
            format: 'retirement-v1',
            pr: 2244,
            head,
            base: 'main',
            rationale: 'The branch is obsolete.',
            evidence: [
                {
                    url: 'https://github.com/jcosta33/sourdaw/pull/2244',
                    observation: 'Owner released the obsolete branch.',
                },
            ],
            findings: [
                {
                    rootCommentId: '1001',
                    threadId: 'PRRT_fixture',
                    authorRepairCommentId: '1002',
                    reviewerConfirmationCommentId: '1003',
                },
            ],
            reviewBodies: [
                {
                    reviewId: 'PRR_fixture',
                    bodyDigest: createHash('sha256').update(body, 'utf8').digest('hex'),
                    rootCommentIds: ['1001'],
                },
            ],
        })
    );
    const reviews = {
        nodes: [{ id: 'PRR_fixture', state: 'CHANGES_REQUESTED', body, commit: { oid: head } }],
        pageInfo: { hasNextPage: false },
    };
    const reviewThreads = {
        nodes: [
            {
                id: 'PRRT_fixture',
                isResolved: true,
                comments: {
                    nodes: [
                        { databaseId: 1001, pullRequestReview: { id: 'PRR_fixture' } },
                        {
                            databaseId: 1002,
                            body: renderReviewRepairReply(repair),
                            author: { __typename: 'Bot', id: 'BOT_fixture_author' },
                        },
                        {
                            databaseId: 1003,
                            body: renderConfirmationReply(repair, head),
                            author: { __typename: 'Bot', id: 'BOT_fixture_reviewer' },
                        },
                    ],
                    pageInfo: { hasNextPage: false },
                },
            },
        ],
        pageInfo: { hasNextPage: false },
    };
    writeFileSync(join(root, 'reviews.json'), JSON.stringify({ reviews, reviewThreads }));
    writeFileSync(
        join(root, 'scripts/githubAppIdentity.ts'),
        `
        import { existsSync, readFileSync } from 'node:fs';
        import { join } from 'node:path';
        export const AUTHOR_BOT_NODE_ID = 'BOT_fixture_author';
        export const AUTHOR_BOT_COMMIT_NAME = 'Fixture';
        export const AUTHOR_BOT_COMMIT_EMAIL = 'fixture@example.invalid';
        export const REVIEWER_BOT_NODE_ID = 'BOT_fixture_reviewer';
        export const REQUIRED_REPOSITORY = 'fixture/repository';
        export const REQUIRED_BASE_BRANCH = 'main';
        export const isAuthorBotNodeId = value => value === AUTHOR_BOT_NODE_ID;
        export const assertTrustedExecutingBlob = () => undefined;
        export const assertTrustedImportClosure = () => undefined;
        export const originMainBlob = () => 'controlled-source-port';
        export const resolvePrimaryRoot = () => process.cwd();
        export const assertRequiredRepository = value => { if (value !== REQUIRED_REPOSITORY) throw new Error('wrong repository'); };
        export function githubAuthorizationGitEnv() {
            throw new Error('unexpected Git authorization environment request in native closure fixture');
        }
        export const spawnCapture = (_command, args) => {
            if (args[0] !== 'api') return REQUIRED_REPOSITORY;
            const state = JSON.parse(readFileSync(join(process.cwd(), 'reviews.json'), 'utf8'));
            if (existsSync(join(process.cwd(), 'marker-posted'))) state.reviews.nodes[0].body += ' A later blocker.';
            return JSON.stringify({ data: { repository: { nameWithOwner: REQUIRED_REPOSITORY, openChildren: { totalCount: 0 },
                pullRequest: { number: 2244, headRefName: 'fix/fixture', author: { __typename: 'Bot', id: AUTHOR_BOT_NODE_ID },
                    allReviews: { totalCount: 1 }, ...state } } } });
        };
        export async function authenticateRole() {
            return { minted: { actorNodeId: AUTHOR_BOT_NODE_ID }, session: { env: process.env, dispose() {} } };
        }
    `
    );
    writeFileSync(
        join(root, 'scripts/supersedePullRequestGh.ts'),
        `
        import { spawnSync } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { pullRequestMutationLockRef, readPullRequestMutationLockOid, readPullRequestMutationLockOwner } from './pullRequestMutationLock.ts';
        export const commentClientMutationId = (number, body) => 'comment:' + number + ':' + body;
        export const isDecimalId = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
        export function shellPort() {
            const root = process.cwd();
            let comments = [];
            const persist = () => writeFileSync(join(root, 'remote.json'), JSON.stringify({ state: 'OPEN', comments }));
            const owner = () => {
                const oid = readPullRequestMutationLockOid(root, pullRequestMutationLockRef(2244), 2244);
                return readPullRequestMutationLockOwner(root, oid, 2244);
            };
            return {
                inspect: number => {
                    const held = owner();
                    writeFileSync(join(root, 'admitted.json'), JSON.stringify({ pid: process.pid, ownerFence: held.ownerFence,
                        psPath: process.env.SOURDAW_TRUSTED_PS_PATH, mutation: held.mutation }));
                    if (${JSON.stringify(mode)} === 'admission') throw new Error('controlled retirement refusal before remote mutation');
                    return { number, repository: 'fixture/repository', headRepository: 'fixture/repository',
                        head: '${head}', headRefName: 'fix/fixture', base: 'main', state: 'OPEN', merged: false, closedAt: null, comments: [...comments] };
                },
                inspectReviewThreads: () => [],
                comment: (number, body) => {
                    const created = { id: 'IC_2001', fullDatabaseId: '2001', body, authorNodeId: 'BOT_fixture_author', authorType: 'Bot' };
                    comments.push(created);
                    persist();
                    const result = spawnSync(process.execPath, ['--run', 'pr:retire', '--', '2244', '--head', '${head}', '--record', join(root, 'retirement.json')],
                        { cwd: root, env: process.env, encoding: 'utf8' });
                    writeFileSync(join(root, 'contender.json'), JSON.stringify({ status: result.status, stderr: result.stderr }));
                    writeFileSync(join(root, 'marker-posted'), 'edited');
                    return { ...created, clientMutationId: commentClientMutationId(number, body) };
                },
                deleteComment: id => { comments = comments.filter(comment => comment.id !== id); persist(); },
                close: () => { throw new Error('retirement must refuse before close'); },
                log: message => console.log(message),
            };
        }
    `
    );
}

export function invokeNativeRetirement(root: string, env: NodeJS.ProcessEnv) {
    return spawnSync(
        process.execPath,
        ['--run', 'pr:retire', '--', '2244', '--head', 'a'.repeat(40), '--record', join(root, 'retirement.json')],
        { cwd: root, env, encoding: 'utf8' }
    );
}
