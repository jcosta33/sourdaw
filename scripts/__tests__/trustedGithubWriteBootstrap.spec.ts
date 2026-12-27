import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { canonicalJson } from '../canonicalRecord.ts';
import { checkTrustedSnapshotClosures, findComputedDynamicSpecifiers } from '../checkTrustedSnapshotClosure.ts';
import { renderConfirmationReply } from '../confirmReviewRepairs.ts';
import {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV,
} from '../prContract.ts';
import { renderReviewRepairReply, type ReviewRepairRecord } from '../reviewRepair.ts';
import {
    BOOTSTRAP_PATH,
    assertTrustedSourceGraph,
    bareModuleSpecifiers,
    commandEntries,
    executeTrustedSnapshot,
    fetchOriginMain,
    GITHUB_ORIGIN_URL,
    type OriginFetchSpawn,
    forwardTrustedSnapshotSignal,
    defaultPort,
    resolveTrustedExecutable,
    verifiedObjectReader,
    resolveTrustedLauncherBinding,
    resolveTrustedPowerShellExecutable,
    snapshotImportSpecifiers,
    trustedDependencyGraphs,
    trustedSnapshotEnv,
    trustedSnapshotRunsDetached,
    TRUSTED_COMMON_DIR_ENV as BOOTSTRAP_TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV as BOOTSTRAP_TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV as BOOTSTRAP_TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV as BOOTSTRAP_TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV as BOOTSTRAP_TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV as BOOTSTRAP_TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV as BOOTSTRAP_TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV as BOOTSTRAP_TRUSTED_PS_PATH_ENV,
} from '../trustedGithubWriteBootstrap.ts';
import { trustedLocalImportClosure } from '../trustedLocalImportClosure.ts';

import { launcherFixtureOrigin, publishLauncherOrigin, writeLocalLauncher } from './fixtures/trustedLauncherOrigin.ts';

const trustedEnvNames = {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV,
};
const bootstrapTrustedEnv: Record<keyof typeof trustedEnvNames, string> = {
    TRUSTED_COMMON_DIR_ENV: BOOTSTRAP_TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV: BOOTSTRAP_TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV: BOOTSTRAP_TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV: BOOTSTRAP_TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV: BOOTSTRAP_TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV: BOOTSTRAP_TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV: BOOTSTRAP_TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV: BOOTSTRAP_TRUSTED_PS_PATH_ENV,
};

const supersessionPaths = [
    'scripts/trustedGithubWriteBootstrap.ts',
    'scripts/supersedePullRequest.ts',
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
    'scripts/tokenBearingChildPlacement.ts',
    'scripts/prContract.ts',
    'scripts/guardFailureReceipt.ts',
];
const retirementPaths = [...supersessionPaths, 'scripts/retirePullRequest.ts', 'scripts/retirementRecord.ts'];
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

type ReviewMutationCommand = 'review:repair' | 'review:confirm';

/** The package, snapshot, coordinator and default process fence are real; authentication refuses. */
function withNativeReviewMutation(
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
            writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
        }
        writeLocalLauncher(join(root, BOOTSTRAP_PATH), launcherFixtureOrigin(root));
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
        const identityPath = join(root, 'scripts/githubAppIdentity.ts');
        const identity = readFileSync(identityPath, 'utf8');
        const authDeclaration = 'export async function authenticateRole(';
        expect(identity).toContain(authDeclaration);
        writeFileSync(
            identityPath,
            `${identity.replace(authDeclaration, 'export async function unusedFixtureAuthenticateRole(')}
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

function invokeNativeReviewMutation(root: string, env: NodeJS.ProcessEnv, command: ReviewMutationCommand) {
    const args = ['--run', command, '--', '2244', '--head', 'a'.repeat(40)];
    if (command === 'review:repair') {
        args.push('--thread', 'PRRT_fixture', '--commit', 'b'.repeat(40), '--summary', 'Bound repair.');
    }
    return spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' });
}

describe.each(['review:repair', 'review:confirm'] as const)('native %s process-tool admission', (command) => {
    it('owns the real pinned default process fence before authentication', () => {
        withNativeReviewMutation(command, (root, _bin, env) => {
            const result = invokeNativeReviewMutation(
                root,
                {
                    ...env,
                    SOURDAW_TRUSTED_PS_PATH: '/forged/ps',
                    SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
                },
                command
            );
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(
                'controlled authentication refusal after review mutation owner acquisition'
            );
            const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
            expect(admitted.role).toBe(command === 'review:repair' ? 'author' : 'reviewer');
            expect(admitted.owner).toMatchObject({
                version: 4,
                operation: 'delivery',
                number: 2244,
                pid: admitted.pid,
                ownerFence: { kind: 'pgid', pgid: admitted.pid, leaderStartedAt: expect.any(String) },
                mutation: { phase: 'prepared', epoch: 0 },
            });
            expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
            expect(admitted.powershellPath).toBeUndefined();
            const lock = spawnSync(
                resolveTrustedExecutable('git'),
                ['rev-parse', '--verify', '--quiet', 'refs/sourdaw/delivery/pr-2244'],
                { cwd: root, env, encoding: 'utf8' }
            );
            expect(lock.status).toBe(1);
        });
    }, 30_000);

    it('detects an omitted fence classification before authentication', () => {
        withNativeReviewMutation(
            command,
            (root, _bin, env) => {
                const result = invokeNativeReviewMutation(root, env, command);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('mutation lock requires the trusted ps executable');
                expect(existsSync(join(root, 'admitted.json'))).toBe(false);
            },
            true
        );
    }, 30_000);

    it('pins required process tools through the launcher on both platforms', () => {
        withNativeReviewMutation(command, (root, bin, env) => {
            expect(resolveTrustedLauncherBinding(root, env, command, 'darwin').psPath).toBe(
                resolveTrustedExecutable('ps')
            );
            expect(resolveTrustedLauncherBinding(root, { ...env, PATH: bin }, command, 'win32').powershellPath).toBe(
                join(bin, 'powershell.exe')
            );
            expect(trustedSnapshotRunsDetached(command, 'darwin')).toBe(true);
            expect(trustedSnapshotRunsDetached(command, 'win32')).toBe(false);
            const missing = join(root, 'missing-tools');
            mkdirSync(missing);
            for (const name of ['git', 'git.exe']) {
                symlinkSync(resolveTrustedExecutable('git'), join(missing, name));
            }
            for (const name of ['gh', 'gh.exe']) {
                symlinkSync(join(bin, name), join(missing, name));
            }
            expect(() =>
                resolveTrustedLauncherBinding(
                    root,
                    {
                        ...env,
                        PATH: missing,
                        SOURDAW_TRUSTED_PS_PATH: '/forged/ps',
                    },
                    command,
                    'darwin'
                )
            ).toThrow('cannot resolve trusted ps executable');
            expect(() =>
                resolveTrustedLauncherBinding(
                    root,
                    {
                        ...env,
                        PATH: missing,
                        SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
                    },
                    command,
                    'win32'
                )
            ).toThrow('cannot resolve trusted powershell executable');
        });
    }, 30_000);
});

/** Only credential and remote-PR ports are controlled; the native launcher, CLI and lock are real. */
function withNativeSupersession(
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
            writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
        }
        writeLocalLauncher(join(root, BOOTSTRAP_PATH), launcherFixtureOrigin(root));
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
            const path = join(root, 'scripts/supersedePullRequest.ts');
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

function invokeNativeSupersession(root: string, env: NodeJS.ProcessEnv, supersededParent = false) {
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

function invokeNativeRetirement(root: string, env: NodeJS.ProcessEnv) {
    return spawnSync(
        process.execPath,
        ['--run', 'pr:retire', '--', '2244', '--head', 'a'.repeat(40), '--record', join(root, 'retirement.json')],
        { cwd: root, env, encoding: 'utf8' }
    );
}

describe('native retirement process-tool admission', () => {
    it('owns the real pinned default process fence before the first retirement PR read', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeRetirement(root, { ...env, SOURDAW_TRUSTED_PS_PATH: '/forged/ps' });
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('controlled retirement refusal before remote mutation');
                const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
                expect(admitted.ownerFence).toMatchObject({
                    kind: 'pgid',
                    pgid: admitted.pid,
                    leaderStartedAt: expect.any(String),
                });
                expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
                expect(admitted.mutation).toEqual({ phase: 'prepared', epoch: 0 });
            },
            undefined,
            false,
            'admission'
        );
    }, 30_000);

    it('excludes a native contender while the creator can still roll its marker back', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeRetirement(root, env);
                expect(result.status).toBe(1);
                expect(result.stderr).toMatch(/review.*body/u);
                const contender = JSON.parse(readFileSync(join(root, 'contender.json'), 'utf8'));
                expect(contender.status).toBe(1);
                expect(contender.stderr).toContain('already being delivered');
                expect(JSON.parse(readFileSync(join(root, 'remote.json'), 'utf8'))).toEqual({
                    state: 'OPEN',
                    comments: [],
                });
                const lock = spawnSync(
                    resolveTrustedExecutable('git'),
                    ['rev-parse', '--verify', '--quiet', 'refs/sourdaw/delivery/pr-2244'],
                    { cwd: root, env, encoding: 'utf8' }
                );
                expect(lock.status).toBe(1);
            },
            undefined,
            false,
            'rollback'
        );
    }, 30_000);

    it.each(['direct-package', 'unfenced-command'] as const)(
        'detects %s before retirement PR I/O',
        { timeout: 30_000 },
        (mutation) => {
            withNativeSupersession(
                (root, _bin, env) => {
                    const result = invokeNativeRetirement(root, env);
                    expect(result.status).toBe(1);
                    expect(result.stderr).toContain('mutation lock requires the trusted ps executable');
                    expect(existsSync(join(root, 'admitted.json'))).toBe(false);
                },
                mutation,
                false,
                'admission'
            );
        }
    );

    it('pins the retirement process tools on both platforms and includes its complete source closure', () => {
        withNativeSupersession(
            (root, bin, env) => {
                expect(resolveTrustedLauncherBinding(root, env, 'pr:retire', 'darwin').psPath).toBe(
                    resolveTrustedExecutable('ps')
                );
                expect(
                    resolveTrustedLauncherBinding(root, { ...env, PATH: bin }, 'pr:retire', 'win32').powershellPath
                ).toBe(join(bin, 'powershell.exe'));
                expect(trustedSnapshotRunsDetached('pr:retire', 'darwin')).toBe(true);
                expect(trustedSnapshotRunsDetached('pr:retire', 'win32')).toBe(false);
                expect([...trustedDependencyGraphs['pr:retire']].sort()).toEqual([...retirementPaths].sort());
            },
            undefined,
            false,
            'admission'
        );
    }, 30_000);
});

describe('native supersession process-tool admission', () => {
    it('forwards the superseded parent flag through the native package into the owned parent proof read', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeSupersession(root, env, true);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('controlled parent proof read before remote mutation');
                const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
                expect(admitted.inspectedNumber).toBe(2245);
                expect(admitted.ownerNumber).toBe(2244);
                expect(admitted.mutation).toEqual({ phase: 'prepared', epoch: 0 });
                expect(admitted.ownerFence.kind).toBe('pgid');
                expect(admitted.ownerFence.pgid).toBe(admitted.pid);
                expect(admitted.ownerFence.leaderStartedAt).toEqual(expect.any(String));
                expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
            },
            undefined,
            true
        );
    }, 30_000);

    it('detects a dropped native parent argument before the parent proof read', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeSupersession(root, env, true);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('replacement PR #2246 does not target fix/fixture-parent');
                expect(result.stderr).not.toContain('controlled parent proof read before remote mutation');
                const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
                expect(admitted.inspectedNumber).toBe(2246);
                expect(admitted.ownerNumber).toBe(2244);
                expect(admitted.mutation).toEqual({ phase: 'prepared', epoch: 0 });
            },
            'dropped-parent-argument',
            true
        );
    }, 30_000);

    it('reaches the real default owner fence through the package and protected snapshot before PR I/O', () => {
        withNativeSupersession((root, _bin, env) => {
            const result = invokeNativeSupersession(root, {
                ...env,
                SOURDAW_TRUSTED_PS_PATH: '/forged/ps',
                SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
            });
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('controlled refusal before remote mutation');
            const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
            expect(admitted.ownerFence.kind).toBe('pgid');
            expect(admitted.ownerFence.pgid).toBeGreaterThan(0);
            expect(admitted.ownerFence.pgid).toBe(admitted.pid);
            expect(admitted.ownerFence.leaderStartedAt).toEqual(expect.any(String));
            expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
            expect(admitted.powershellPath).toBeUndefined();
        });
    }, 30_000);

    it.each(['direct-package', 'unfenced-command'] as const)(
        'detects %s before the first PR port call',
        { timeout: 30_000 },
        (mutation) => {
            withNativeSupersession((root, _bin, env) => {
                const result = invokeNativeSupersession(root, env);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('mutation lock requires the trusted ps executable');
                expect(existsSync(join(root, 'admitted.json'))).toBe(false);
            }, mutation);
        }
    );

    it('freezes POSIX ps and Windows PowerShell for the same supersession command', () => {
        withNativeSupersession((root, bin, env) => {
            const posix = resolveTrustedLauncherBinding(root, env, 'pr:supersede', 'darwin');
            expect(posix.psPath).toBe(resolveTrustedExecutable('ps'));
            expect(posix.powershellPath).toBeUndefined();
            const windows = resolveTrustedLauncherBinding(root, { ...env, PATH: bin }, 'pr:supersede', 'win32');
            expect(windows.powershellPath).toBe(join(bin, 'powershell.exe'));
            expect(windows.psPath).toBeUndefined();
            expect(trustedSnapshotRunsDetached('pr:supersede', 'darwin')).toBe(true);
            expect(trustedSnapshotRunsDetached('pr:supersede', 'win32')).toBe(false);
        });
    }, 30_000);

    it('refuses missing process tools instead of accepting inherited forged pins', () => {
        withNativeSupersession((root, bin, env) => {
            const missing = join(root, 'missing-tools');
            mkdirSync(missing);
            symlinkSync(resolveTrustedExecutable('git'), join(missing, 'git'));
            symlinkSync(join(bin, 'gh'), join(missing, 'gh'));
            const forged = { ...env, PATH: missing, SOURDAW_TRUSTED_PS_PATH: '/forged/ps' };
            expect(() => resolveTrustedLauncherBinding(root, forged, 'pr:supersede', 'darwin')).toThrow(
                'cannot resolve trusted ps executable'
            );
            symlinkSync(resolveTrustedExecutable('git'), join(missing, 'git.exe'));
            symlinkSync(join(bin, 'gh.exe'), join(missing, 'gh.exe'));
            expect(() =>
                resolveTrustedLauncherBinding(
                    root,
                    {
                        ...forged,
                        SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
                    },
                    'pr:supersede',
                    'win32'
                )
            ).toThrow('cannot resolve trusted powershell executable');
            expect(existsSync(join(root, 'admitted.json'))).toBe(false);
        });
    }, 30_000);
});

describe('snapshotImportSpecifiers', () => {
    it('ignores from, import, and dynamic-import shapes inside comments', () => {
        const source = `
            // we used to read it from 'yaml'
            /* also import 'yaml' and import('yaml') once */
            export const ok = 1;
        `;

        expect(snapshotImportSpecifiers(source)).toEqual([]);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('ignores import-shaped prose inside a string literal', () => {
        const source = `
            const note = "import 'yaml' first";
            export const ok = 1;
        `;

        expect(snapshotImportSpecifiers(source)).toEqual([]);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('collects real from, side-effect, and dynamic import specifiers', () => {
        const source = `
            import { parse } from 'yaml';
            import 'yaml';
            const load = await import('yaml');
        `;

        expect(snapshotImportSpecifiers(source)).toEqual(['yaml']);
        expect(bareModuleSpecifiers(source)).toEqual(['yaml']);
    });

    it('ignores import-shaped prose inside a template literal', () => {
        const source = `
            const note = \`from 'yaml' and import 'yaml' and import('yaml')\`;
            export const ok = 1;
        `;

        expect(snapshotImportSpecifiers(source)).toEqual([]);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('collects dynamic imports inside template interpolations', () => {
        const source = "const x = `h ${await import('yaml')}`;";

        expect(snapshotImportSpecifiers(source)).toEqual(['yaml']);
        expect(bareModuleSpecifiers(source)).toEqual(['yaml']);
    });

    it('bounds the walk on a division after a parenthesized member expression inside a template', () => {
        // #4934: the regex-prefix question re-entered itself through this shape, one frame per round,
        // until the scan threw RangeError. Each of the four expressions names one part of the shape.
        expect(snapshotImportSpecifiers('const x = `${(a.b / 1000).toFixed(1)}`;')).toEqual([]);
        expect(snapshotImportSpecifiers('const x = `${(a / 1000).toFixed(1)}`;')).toEqual([]);
        expect(snapshotImportSpecifiers('const x = (a.b / 1000).toFixed(1);')).toEqual([]);
        expect(snapshotImportSpecifiers('const x = `${a.b / 1000}`;')).toEqual([]);
    });

    it('keeps scanning past that shape instead of stopping at the bounded walk', () => {
        // The bound answers the re-entrant question with a division, which keeps the walk moving. A
        // reading that consumed the region as a regex would hide both of these loads (#4934).
        expect(snapshotImportSpecifiers("const x = `${(a.b / 1000).toFixed(1)}`;\nimport 'yaml';")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("const x = `${(a.b / 1000).toFixed(1)}${await import('yaml')}`;")).toEqual([
            'yaml',
        ]);
    });

    it('ends // comments at CR so a following import is still collected', () => {
        const source = "// comment\rimport fs from 'fs';\n";

        expect(snapshotImportSpecifiers(source)).toEqual(['fs']);
        expect(bareModuleSpecifiers(source)).toEqual(['fs']);
    });

    it('ends // comments at LS or PS so a following import is still collected', () => {
        expect(snapshotImportSpecifiers("// comment\u2028import fs from 'fs';\n")).toEqual(['fs']);
        expect(snapshotImportSpecifiers("// comment\u2029import fs from 'fs';\n")).toEqual(['fs']);
        expect(bareModuleSpecifiers("// comment\u2028import fs from 'fs';\n")).toEqual(['fs']);
        expect(bareModuleSpecifiers("// comment\u2029import fs from 'fs';\n")).toEqual(['fs']);
    });

    it('collects imports separated by LS or PS whitespace', () => {
        expect(snapshotImportSpecifiers("import\u2028'yaml'")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("from\u2029'yaml'")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import\u2028('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import\u2028'yaml'")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("from\u2029'yaml'")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import\u2028('yaml')")).toEqual(['yaml']);
    });

    it('collects static template literal dynamic import specifiers', () => {
        expect(snapshotImportSpecifiers('await import(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('await import(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('await import(`yaml${x}`)')).toEqual([]);
        expect(bareModuleSpecifiers('await import(`yaml${x}`)')).toEqual([]);
    });

    it('unwraps grouping parentheses around dynamic import specifiers', () => {
        expect(snapshotImportSpecifiers("await import(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("await import( ('yaml') )")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("await import(/*c*/('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('await import((`yaml`))')).toEqual(['yaml']);
        expect(bareModuleSpecifiers("await import(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('await import((`yaml${x}`))')).toEqual([]);
        expect(bareModuleSpecifiers('await import((`yaml${x}`))')).toEqual([]);
    });

    it('does not collect method-call import() after . or ?.', () => {
        expect(snapshotImportSpecifiers("registry.import('yaml');")).toEqual([]);
        expect(snapshotImportSpecifiers("registry?.import('yaml');")).toEqual([]);
        expect(bareModuleSpecifiers("registry.import('yaml');")).toEqual([]);
        expect(snapshotImportSpecifiers("await import('yaml');")).toEqual(['yaml']);
    });

    it('does not treat relative or node: specifiers as bare', () => {
        const source = `
            import { join } from 'node:path';
            import { helper } from './foo.ts';
        `;

        expect(snapshotImportSpecifiers(source).sort()).toEqual(['./foo.ts', 'node:path']);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('collects import.meta.resolve specifiers across quotes, grouping parens, and await', () => {
        expect(snapshotImportSpecifiers("import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('import.meta.resolve("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('import.meta.resolve("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('import.meta.resolve(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('import.meta.resolve(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("await import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("await import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import.meta.resolve(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import.meta.resolve(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import.meta.resolve( ('yaml') )")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import.meta.resolve( ('yaml') )")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import?.meta?.resolve?.('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import?.meta?.resolve?.('yaml')")).toEqual(['yaml']);
    });

    it('ignores dynamic expressions in import.meta.resolve', () => {
        expect(snapshotImportSpecifiers('import.meta.resolve(`yaml${x}`)')).toEqual([]);
        expect(bareModuleSpecifiers('import.meta.resolve(`yaml${x}`)')).toEqual([]);
    });

    it('ignores method-call import.meta.resolve after property access', () => {
        expect(snapshotImportSpecifiers("obj.import.meta.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.import.meta.resolve('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.import.meta.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.import.meta.resolve('yaml')")).toEqual([]);
    });

    it('collects require and require.resolve specifiers across quotes, grouping parens, and optional chaining', () => {
        expect(snapshotImportSpecifiers("require('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require( ('yaml') )")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require( ('yaml') )")).toEqual(['yaml']);

        expect(snapshotImportSpecifiers("require.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require.resolve("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require.resolve("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require.resolve(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require.resolve(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require.resolve(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require.resolve(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require?.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require?.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require?.resolve?.('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require?.resolve?.('yaml')")).toEqual(['yaml']);
    });

    it('ignores method-call require after property access', () => {
        expect(snapshotImportSpecifiers("obj.require('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.require('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.require('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.require('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj.require.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.require.resolve('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.require?.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.require?.resolve('yaml')")).toEqual([]);
    });

    it('collects a require load hidden by a dot-ending line comment', () => {
        expect(snapshotImportSpecifiers("// Fall back to the plugin entry.\nrequire('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("// Fall back to the plugin entry.\nrequire('yaml')")).toEqual(['yaml']);
    });

    it('collects a require load spread into an array', () => {
        expect(snapshotImportSpecifiers("[...require('yaml')]")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("[...require('yaml')]")).toEqual(['yaml']);
    });

    it('collects createRequire chained calls across quotes, grouping parens, and optional chaining', () => {
        expect(snapshotImportSpecifiers("createRequire(import.meta.url)('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("createRequire(import.meta.url)('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('createRequire(import.meta.url)("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('createRequire(import.meta.url)("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('createRequire(import.meta.url)(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('createRequire(import.meta.url)(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("createRequire(import.meta.url)(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("createRequire(import.meta.url)(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("createRequire(import.meta.url)?.('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("createRequire(import.meta.url)?.('yaml')")).toEqual(['yaml']);
    });

    it('ignores dynamic expressions in createRequire chained calls', () => {
        expect(snapshotImportSpecifiers('createRequire(import.meta.url)(`yaml${x}`)')).toEqual([]);
        expect(bareModuleSpecifiers('createRequire(import.meta.url)(`yaml${x}`)')).toEqual([]);
    });

    it('handles regex literals and nested template literals without hiding or fabricating imports', () => {
        expect(snapshotImportSpecifiers(`/from 'yaml'/`)).toEqual([]);
        expect(snapshotImportSpecifiers("const x = /a/*/b/;\nimport { parse } from 'yaml';")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("const x = /\"'/;\nimport 'evil-pkg';")).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers("const x = /`/;\nimport 'evil-pkg';")).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers("const x = /\\/\\//;\nimport 'evil-pkg';")).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('if (ok) /don\'t/.test(l);\nimport "evil-pkg";')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(/)/)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(`${`a)b`}`)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(`${typeof /\'/}`)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(
            snapshotImportSpecifiers('createRequire(`${(() => { if (ok) /\'/.test(x); })()}`)("evil-pkg");')
        ).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(a.return / b)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire((() => { if (ok) /\'/.test(x); })())("evil-pkg");')).toEqual([
            'evil-pkg',
        ]);
        expect(snapshotImportSpecifiers('export default /\'/;\nimport "evil-pkg";')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('const x = a / /\'/;\nimport "evil-pkg";')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('if (ok) { foo(); }\n/\'/.test(l);\nimport "evil-pkg";')).toEqual(['evil-pkg']);
    });

    it('ignores method-call createRequire after property access', () => {
        expect(snapshotImportSpecifiers("obj.createRequire(import.meta.url)('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.createRequire(import.meta.url)('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.createRequire(import.meta.url)('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.createRequire(import.meta.url)('yaml')")).toEqual([]);
    });
});

describe('checkTrustedSnapshotClosure', () => {
    it('passes on every real TrustedGithubWriteCommand closure and BOOTSTRAP_PATH', () => {
        const repositoryRoot = resolve(import.meta.dirname, '../..');
        expect(() => checkTrustedSnapshotClosures(repositoryRoot)).not.toThrow();
    });

    it.each([
        { label: 'computed import(x)', source: 'await import(x);', expected: ['import(...)'] },
        { label: 'template interpolation import', source: 'await import(`./${x}.ts`);', expected: ['import(...)'] },
        { label: 'concatenation import', source: "await import('./a' + x);", expected: ['import(...)'] },
        { label: 'computed require(x)', source: 'require(x);', expected: ['require(...)'] },
        { label: 'computed require.resolve(x)', source: 'require.resolve(x);', expected: ['require(...)'] },
        {
            label: 'direct createRequire(import.meta.url)(x)',
            source: 'createRequire(import.meta.url)(x);',
            expected: ['createRequire(...)(...)'],
        },
        { label: 'comma-wrapped (0, require)(x)', source: '(0, require)(x);', expected: ['require(...)'] },
        { label: 'double-parenthesized ((require))(x)', source: '((require))(x);', expected: ['require(...)'] },
        {
            label: 'aliased require',
            source: 'const load = require; load(x);',
            expected: ['require(...)'],
        },
        {
            label: 'bound createRequire result',
            source: 'const load = createRequire(import.meta.url); load(x);',
            expected: ['require(...)'],
        },
        {
            label: 'aliased createRequire import',
            source: "import { createRequire as makeReq } from 'node:module'; makeReq(import.meta.url)(x);",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'namespace createRequire import',
            source: "import * as mod from 'node:module'; mod.createRequire(import.meta.url)(x);",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'bound require.resolve',
            source: 'const r = require.resolve; r(x);',
            expected: ['require(...)'],
        },
        {
            label: 'bound require.bind(null)',
            source: 'const b = require.bind(null); b(x);',
            expected: ['require(...)'],
        },
        { label: 'angle-bracket type assertion', source: 'require(<string>x);', expected: ['require(...)'] },
        { label: 'non-null assertion', source: 'require(x!);', expected: ['require(...)'] },
        {
            label: 'object destructuring default',
            source: 'const { a = require(x) } = obj;',
            expected: ['require(...)'],
        },
        {
            label: 'array destructuring default',
            source: 'const [a = require(x)] = arr;',
            expected: ['require(...)'],
        },
        {
            label: 'catch destructuring default',
            source: 'try {} catch ({ a = require(x) }) {}',
            expected: ['require(...)'],
        },
        {
            label: 'for-of destructuring default',
            source: 'for (const { a = require(x) } of arr) {}',
            expected: ['require(...)'],
        },
        {
            label: 'computed destructuring property name',
            source: 'const { [require(x)]: a } = obj;',
            expected: ['require(...)'],
        },
        {
            label: 'class extends heritage expression',
            source: 'class C extends require(x) {}',
            expected: ['require(...)'],
        },
        {
            label: 'hoisted aliased createRequire import',
            source: "function f() { return make(import.meta.url)(x); }\nimport { createRequire as make } from 'node:module';",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'hoisted namespace createRequire import',
            source: "function f() { return m.createRequire(import.meta.url)(x); }\nimport * as m from 'node:module';",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'angle-bracket assertion on string literal',
            source: "await import(<string>'evil-pkg');",
            expected: ['import(...)'],
        },
        {
            label: 'non-null assertion on string literal',
            source: "require('evil-pkg'!);",
            expected: ['require(...)'],
        },
    ])('detects $label', ({ source, expected }) => {
        expect(findComputedDynamicSpecifiers(source)).toEqual(expected);
    });

    it.each([
        { label: 'class method named require', source: 'class C { require(s: string) {} }' },
        { label: 'interface member named require', source: 'interface L { require(s: string): unknown }' },
        { label: 'type literal member named require', source: 'type L = { require(s: string): unknown }' },
        { label: 'function declaration named require', source: 'function require(s: string) {}' },
        { label: 'arbitrary object require method', source: 'obj.require(x);' },
        { label: 'regex literal with apostrophe', source: "if (ok) /don't/.test(line);" },
        { label: 'regex literal containing require(x)', source: 'const re = /require(x)/;' },
        { label: 'type declaration', source: 'type T = typeof import("./foo.ts");' },
        { label: 'comments and strings', source: "// require(x)\nconst s = 'import(x)';" },
        { label: 'static string literal import', source: "await import('./foo.ts');" },
        { label: 'static template literal import', source: 'await import(`./foo.ts`);' },
        { label: 'static literal with as', source: "await import('./foo.ts' as string);" },
        { label: 'static literal with satisfies', source: "await import('./foo.ts' satisfies string);" },
        { label: 'static literal in parens', source: "await import(('./foo.ts'));" },
        {
            label: 'static literal with options arg',
            source: "await import('./foo.json', { with: { type: 'json' } });",
        },
    ])('does not false-positive on $label', ({ source }) => {
        expect(findComputedDynamicSpecifiers(source)).toEqual([]);
    });
});

describe('trusted GitHub write snapshot launcher', () => {
    it.each([
        ['deliver', true],
        ['issue:reconcile', false],
        ['lane:publish', false],
        ['review:publish', true],
        ['review:publish:recover', true],
        ['review:repair', true],
        ['review:confirm', true],
        ['review:resolve', false],
        ['review:shadow-status', false],
        ['ruleset:harden', false],
    ] as const)('uses a detached POSIX process group only for %s: %s', (command, expected) => {
        expect(trustedSnapshotRunsDetached(command, 'linux')).toBe(expected);
        expect(trustedSnapshotRunsDetached(command, 'darwin')).toBe(expected);
        expect(trustedSnapshotRunsDetached(command, 'win32')).toBe(false);
    });

    it('forwards cancellation to the exact detached POSIX child group', () => {
        const forwarded: Array<{ target: number; signal: NodeJS.Signals }> = [];

        forwardTrustedSnapshotSignal(42, true, 'linux', 'SIGTERM', (target, signal) => {
            forwarded.push({ target, signal });
        });

        expect(forwarded).toEqual([{ target: -42, signal: 'SIGTERM' }]);
    });

    it('forwards non-detached and Windows cancellation to the child PID', () => {
        const forwarded: Array<{ target: number; signal: NodeJS.Signals }> = [];
        const send = (target: number, signal: NodeJS.Signals) => forwarded.push({ target, signal });

        forwardTrustedSnapshotSignal(42, false, 'linux', 'SIGINT', send);
        forwardTrustedSnapshotSignal(42, true, 'win32', 'SIGHUP', send);

        expect(forwarded).toEqual([
            { target: 42, signal: 'SIGINT' },
            { target: 42, signal: 'SIGHUP' },
        ]);
    });

    it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
        'forwards %s cancellation to the detached snapshot child group and waits for it to terminate',
        async (signal) => {
            await expect(
                executeTrustedSnapshot('review:publish', [], {
                    commit: 'test-snapshot',
                    sources: new Map([
                        [
                            'scripts/publishReview.ts',
                            [
                                'export async function runPublishReviewCli() {',
                                '  const keepAlive = setInterval(() => undefined, 10000);',
                                `  setTimeout(() => process.kill(process.ppid, '${signal}'), 100);`,
                                '  await new Promise(() => undefined);',
                                '  clearInterval(keepAlive);',
                                '  return 0;',
                                '}',
                            ].join('\n'),
                        ],
                    ]),
                })
            ).rejects.toThrow(`trusted snapshot terminated by ${signal}`);
        }
    );
});

/**
 * The launcher compares only its own file with the pinned blob, so any working-tree module it loads
 * before that comparison runs unchecked beside the operator's credentials. Every module it names
 * must therefore be a Node builtin, except the one `yaml` parser it loads lazily for `deliver` after
 * the pin check.
 */
describe('launcher self-containment before the pin check', () => {
    const bootstrapSource = readFileSync(join(repositoryRoot, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8');

    it('names no module other than a node builtin and its lazy yaml parser', () => {
        expect(snapshotImportSpecifiers(bootstrapSource).filter((specifier) => !specifier.startsWith('node:'))).toEqual(
            ['yaml']
        );
    });

    it.each(Object.keys(trustedEnvNames) as (keyof typeof trustedEnvNames)[])(
        'spells %s exactly as the runners read it',
        (name) => {
            expect(bootstrapTrustedEnv[name]).toBe(trustedEnvNames[name]);
        }
    );
});

describe('trusted executable resolution', () => {
    function executable(path: string): void {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, '#!/bin/sh\nexit 0\n');
        chmodSync(path, 0o700);
    }

    function withPlantedWorkingDirectory(run: (root: string, absoluteBin: string) => void): void {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-trusted-path-')));
        const originalCwd = process.cwd();
        try {
            const cwd = join(root, 'cwd');
            const absoluteBin = join(root, 'operator-bin');
            for (const name of ['git', 'gh', 'powershell']) {
                executable(join(cwd, name));
                executable(join(cwd, 'rel', name));
                executable(join(absoluteBin, name));
            }
            process.chdir(cwd);
            run(root, absoluteBin);
        } finally {
            process.chdir(originalCwd);
            rmSync(root, { recursive: true, force: true });
        }
    }

    it.each(['git', 'gh'] as const)('resolves %s past empty and relative PATH entries', (name) => {
        withPlantedWorkingDirectory((_root, absoluteBin) => {
            const env = { PATH: ['', 'rel', absoluteBin].join(delimiter) };
            expect(resolveTrustedExecutable(name, env, 'darwin')).toBe(join(absoluteBin, name));
        });
    });

    it.each(['git', 'gh'] as const)('refuses %s when PATH holds only empty and relative entries', (name) => {
        withPlantedWorkingDirectory(() => {
            const env = { PATH: ['', 'rel', '.'].join(delimiter) };
            expect(() => resolveTrustedExecutable(name, env, 'darwin')).toThrow(
                `cannot resolve trusted ${name} executable`
            );
        });
    });

    it('resolves powershell past empty and relative PATH entries, and refuses when none is absolute', () => {
        withPlantedWorkingDirectory((_root, absoluteBin) => {
            const env = { PATH: ['', 'rel', absoluteBin].join(delimiter) };
            expect(resolveTrustedPowerShellExecutable(env, 'linux')).toBe(join(absoluteBin, 'powershell'));
            expect(() => resolveTrustedPowerShellExecutable({ PATH: ['', 'rel'].join(delimiter) }, 'linux')).toThrow(
                'cannot resolve trusted powershell executable'
            );
        });
    });
});

/**
 * Both commands mint the author App's token. Run from the package script directly, each compared only
 * its entry file with origin/main while its imports loaded from whatever checkout launched it, so they
 * route through the launcher, which executes the whole pinned closure.
 */
describe.each([
    { command: 'branch:prune' as const, entry: 'scripts/pruneRemoteBranches.ts', runner: 'runPruneRemoteBranchesCli' },
    { command: 'release:cut' as const, entry: 'scripts/cutRelease.ts', runner: 'runCutReleaseCli' },
])('author-token command $command', ({ command, entry, runner }) => {
    const readSource = (path: string): string | undefined => {
        try {
            return readFileSync(join(repositoryRoot, path), 'utf8');
        } catch {
            return undefined;
        }
    };

    it('routes its package script through the launcher', () => {
        const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
        expect(manifest.scripts[command]).toBe(`node scripts/trustedGithubWriteBootstrap.ts ${command}`);
        expect(commandEntries[command]).toEqual({ path: entry, runner });
    });

    it('declares exactly the closure its entry imports', () => {
        const declared = trustedDependencyGraphs[command];
        expect(declared.slice(0, 2)).toEqual([BOOTSTRAP_PATH, entry]);
        expect(new Set(declared)).toEqual(
            new Set([
                ...trustedLocalImportClosure(BOOTSTRAP_PATH, readSource),
                ...trustedLocalImportClosure(entry, readSource),
            ])
        );
    });

    it('runs from the pinned snapshot alone', { timeout: 30_000 }, async () => {
        const sources = new Map(
            trustedDependencyGraphs[command].map((path) => [path, readSource(path) ?? `missing ${path}`])
        );
        expect(() => assertTrustedSourceGraph(command, sources)).not.toThrow();
        await expect(executeTrustedSnapshot(command, ['--help'], { commit: 'pinned-sha', sources })).resolves.toBe(0);
    });
});

/**
 * The pin is the commit GitHub reports for main, never a local ref or the shared repository's config:
 * `refs/remotes/origin/main`, the remote URL and every transport key live where a lane can write, so
 * the launcher asks GitHub by explicit URL from a fresh repository of its own and fails closed.
 */
describe('fetchOriginMain', () => {
    const pinned = 'e'.repeat(40);
    const seed = 'f'.repeat(40);
    type Call = { args: string[]; cwd: string; env: NodeJS.ProcessEnv };
    type Reply = { status: number | null; stdout?: string; stderr?: string };

    function scripted(replies: (args: string[]) => Reply): { spawn: OriginFetchSpawn; calls: Call[] } {
        const calls: Call[] = [];
        return {
            calls,
            spawn: (_command, args, options) => {
                calls.push({ args, cwd: options.cwd, env: options.env });
                const reply = replies(args);
                return { status: reply.status, stdout: reply.stdout ?? '', stderr: reply.stderr ?? '' };
            },
        };
    }

    function healthy(args: string[]): Reply {
        if (args.includes('ls-remote')) {
            return { status: 0, stdout: `${pinned}\trefs/heads/main\n` };
        }
        if (args[0] === 'rev-parse') {
            return { status: 1 };
        }
        return { status: 0 };
    }

    const input = { gitPath: '/usr/bin/git', primaryRoot: '/repo', commonDir: '/repo/.git' };

    it('pins the commit GitHub reports from a fresh repository sharing only the object store', () => {
        const { spawn, calls } = scripted(healthy);

        expect(fetchOriginMain(input, spawn)).toEqual({ commit: pinned });

        expect(calls.map(({ args }) => args)).toEqual([
            ['init', '--quiet', '--bare', '--template='],
            ['config', 'gc.auto', '0'],
            ['config', 'maintenance.auto', 'false'],
            ['config', 'fetch.writeCommitGraph', 'false'],
            ['config', 'core.askPass', ''],
            ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'],
            ['ls-remote', GITHUB_ORIGIN_URL, 'refs/heads/main'],
            [
                'fetch',
                '--no-tags',
                '--no-auto-gc',
                '--no-write-fetch-head',
                GITHUB_ORIGIN_URL,
                '+refs/heads/main:refs/pinned/main',
            ],
            ['cat-file', '-e', `${pinned}^{commit}`],
            ['-c', 'core.hooksPath=/dev/null', 'update-ref', '--no-deref', 'refs/remotes/origin/main', pinned],
        ]);
        const pinCalls = calls.filter(({ cwd }) => cwd !== '/repo');
        const pinRepository = pinCalls[0]?.env.GIT_DIR;
        expect(pinRepository).toBeDefined();
        for (const { cwd, env } of pinCalls) {
            expect(cwd).toBe(pinRepository);
            expect(env).toMatchObject({
                GIT_DIR: pinRepository,
                GIT_OBJECT_DIRECTORY: '/repo/.git/objects',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_SYSTEM: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
                GIT_NO_REPLACE_OBJECTS: '1',
            });
        }
        expect(pinCalls.map(({ args }) => args[0])).toEqual([
            'init',
            'config',
            'config',
            'config',
            'config',
            'ls-remote',
            'fetch',
            'cat-file',
        ]);
        expect(existsSync(pinRepository ?? '')).toBe(false);
    });

    it.each([
        ['a local commit', { status: 0 }, true],
        ['a commit absent from the store', { status: 1 }, false],
    ])('offers the tracking ref as a negotiation hint only when it names %s', (_label, present, offered) => {
        const { spawn, calls } = scripted((args) => {
            if (args[0] === 'rev-parse') {
                return { status: 0, stdout: `${seed}\n` };
            }
            if (args[0] === 'cat-file' && args[2] === `${seed}^{commit}`) {
                return present;
            }
            return healthy(args);
        });

        expect(fetchOriginMain(input, spawn)).toEqual({ commit: pinned });
        expect(calls.some(({ args }) => args.join(' ') === `update-ref refs/pinned/seed ${seed}`)).toBe(offered);
    });

    it.each([
        ['a failed ls-remote', { status: 128, stderr: 'fatal: unable to access' }],
        ['no main line', { status: 0, stdout: '' }],
        ['two lines', { status: 0, stdout: `${pinned}\trefs/heads/main\n${pinned}\trefs/heads/main\n` }],
        ['another ref', { status: 0, stdout: `${pinned}\trefs/heads/mainline\n` }],
        ['a short object name', { status: 0, stdout: `${'e'.repeat(39)}\trefs/heads/main\n` }],
    ])('refuses %s and never falls back to the local ref', (_label, reply) => {
        const { spawn, calls } = scripted((args) => (args.includes('ls-remote') ? reply : healthy(args)));
        expect(() => fetchOriginMain(input, spawn)).toThrow(/cannot pin origin\/main from GitHub/);
        expect(calls.some(({ args }) => args.includes('fetch') || args.includes('update-ref'))).toBe(false);
    });

    it.each([
        ['an uncreatable pin repository', (args: string[]) => args[0] === 'init'],
        ['a failed fetch', (args: string[]) => args.includes('fetch')],
        ['a commit the fetch did not bring', (args: string[]) => args[0] === 'cat-file'],
        ['an unwritable tracking ref', (args: string[]) => args.includes('update-ref')],
    ])('refuses %s', (_label, failing) => {
        const { spawn } = scripted((args) => (failing(args) ? { status: 1, stderr: 'boom' } : healthy(args)));
        expect(() => fetchOriginMain(input, spawn)).toThrow(/cannot pin origin\/main from GitHub/);
    });

    it('replaces a tracking ref planted as a symref instead of moving the branch it names', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-origin-symref-')));
        const gitPath = resolveTrustedExecutable('git');
        const gitAt = (cwd: string, ...args: string[]) => {
            const result = spawnSync(gitPath, args, {
                cwd,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'Fixture',
                    GIT_AUTHOR_EMAIL: 'fixture@example.test',
                    GIT_COMMITTER_NAME: 'Fixture',
                    GIT_COMMITTER_EMAIL: 'fixture@example.test',
                },
            });
            return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
        };
        const git = (cwd: string, ...args: string[]) => {
            const result = gitAt(cwd, ...args);
            expect(result.status, result.stderr).toBe(0);
            return result.stdout;
        };
        try {
            const primary = join(root, 'primary');
            const origin = join(root, 'origin.git');
            git(root, 'init', '--quiet', '-b', 'main', primary);
            git(primary, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'victim');
            const victim = git(primary, 'rev-parse', 'HEAD');
            git(primary, 'branch', 'victim', victim);
            git(primary, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'origin main');
            const truth = git(primary, 'rev-parse', 'HEAD');
            git(root, 'init', '--quiet', '--bare', origin);
            git(primary, 'push', '--quiet', origin, `${truth}:refs/heads/main`);
            git(primary, 'symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/victim');
            const originUrl = pathToFileURL(origin).href;
            const spawn: OriginFetchSpawn = (command, args, options) => {
                const result = spawnSync(
                    command,
                    args.map((arg) => (arg === GITHUB_ORIGIN_URL ? originUrl : arg)),
                    { ...options, encoding: 'utf8' }
                );
                return { status: result.status, stdout: result.stdout, stderr: result.stderr };
            };

            expect(fetchOriginMain({ gitPath, primaryRoot: primary, commonDir: join(primary, '.git') }, spawn)).toEqual(
                { commit: truth }
            );
            expect(git(primary, 'rev-parse', 'refs/heads/victim')).toBe(victim);
            expect(gitAt(primary, 'symbolic-ref', '--quiet', 'refs/remotes/origin/main').status).toBe(1);
            expect(git(primary, 'rev-parse', 'refs/remotes/origin/main')).toBe(truth);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('pins the true origin commit whatever transport config the shared repository plants', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-origin-pin-')));
        const gitPath = resolveTrustedExecutable('git');
        const gitAt = (cwd: string, ...args: string[]) => {
            const result = spawnSync(gitPath, args, {
                cwd,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'Fixture',
                    GIT_AUTHOR_EMAIL: 'fixture@example.test',
                    GIT_COMMITTER_NAME: 'Fixture',
                    GIT_COMMITTER_EMAIL: 'fixture@example.test',
                },
            });
            expect(result.status, result.stderr).toBe(0);
            return result.stdout.trim();
        };
        try {
            const primary = join(root, 'primary');
            const trueOrigin = join(root, 'true.git');
            const forgedOrigin = join(root, 'forged.git');
            const hookRan = join(root, 'hook-ran');
            gitAt(root, 'init', '--quiet', '-b', 'main', primary);
            gitAt(primary, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'base');
            const base = gitAt(primary, 'rev-parse', 'HEAD');
            gitAt(root, 'init', '--quiet', '--bare', trueOrigin);
            gitAt(root, 'init', '--quiet', '--bare', forgedOrigin);
            gitAt(primary, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'true main');
            const truth = gitAt(primary, 'rev-parse', 'HEAD');
            gitAt(primary, 'push', '--quiet', trueOrigin, `${truth}:refs/heads/main`);
            gitAt(primary, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'forged main');
            const forged = gitAt(primary, 'rev-parse', 'HEAD');
            gitAt(primary, 'push', '--quiet', forgedOrigin, `${forged}:refs/heads/main`);
            gitAt(primary, 'update-ref', 'refs/heads/main', base);
            gitAt(primary, 'update-ref', 'refs/remotes/origin/main', base);
            gitAt(primary, 'reflog', 'expire', '--expire=now', '--all');
            gitAt(primary, 'gc', '--quiet', '--prune=now');
            expect(spawnSync(gitPath, ['cat-file', '-e', truth], { cwd: primary }).status).not.toBe(0);
            // Everything a lane can plant in the shared config: a rewrite of the URL the launcher
            // asks, a forced resolve and CA for the GitHub host, and a hook the fetch would run.
            const trueUrl = pathToFileURL(trueOrigin).href;
            gitAt(primary, 'config', `url.${pathToFileURL(forgedOrigin).href}.insteadOf`, trueUrl);
            gitAt(primary, 'config', 'http.curloptResolve', 'github.com:443:127.0.0.1');
            gitAt(primary, 'config', 'http.sslCAInfo', join(root, 'lane-ca.pem'));
            mkdirSync(join(root, 'hooks'));
            writeFileSync(
                join(root, 'hooks', 'reference-transaction'),
                `#!/bin/sh\ntouch ${JSON.stringify(hookRan)}\n`
            );
            chmodSync(join(root, 'hooks', 'reference-transaction'), 0o700);
            gitAt(primary, 'config', 'core.hooksPath', join(root, 'hooks'));
            // GitHub is the local true origin; every git call is real.
            const spawn: OriginFetchSpawn = (command, args, options) => {
                const result = spawnSync(
                    command,
                    args.map((arg) => (arg === GITHUB_ORIGIN_URL ? trueUrl : arg)),
                    { ...options, encoding: 'utf8' }
                );
                return { status: result.status, stdout: result.stdout, stderr: result.stderr };
            };

            expect(fetchOriginMain({ gitPath, primaryRoot: primary, commonDir: join(primary, '.git') }, spawn)).toEqual(
                { commit: truth }
            );
            expect(gitAt(primary, 'rev-parse', 'refs/remotes/origin/main')).toBe(truth);
            expect(gitAt(primary, 'cat-file', '-t', truth)).toBe('commit');
            expect(gitAt(primary, 'for-each-ref', '--format=%(refname)', 'refs/pinned')).toBe('');
            expect(existsSync(hookRan)).toBe(false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

/**
 * Git does not re-hash a loose object on read, so a lane can plant forged bytes under a real id in the
 * shared object store. Each pinned read must hash every object it walks and refuse a mismatch.
 */
describe('verifiedObjectReader', () => {
    function objectRepository(root: string, objectFormat = 'sha1') {
        const gitPath = resolveTrustedExecutable('git');
        const git = (...args: string[]) => {
            const result = spawnSync(gitPath, args, {
                cwd: root,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'Fixture',
                    GIT_AUTHOR_EMAIL: 'fixture@example.test',
                    GIT_COMMITTER_NAME: 'Fixture',
                    GIT_COMMITTER_EMAIL: 'fixture@example.test',
                },
            });
            expect(result.status, result.stderr).toBe(0);
            return result.stdout.trim();
        };
        git('init', '--quiet', '-b', 'main', `--object-format=${objectFormat}`);
        mkdirSync(join(root, 'scripts'));
        writeFileSync(join(root, 'scripts', 'closure.ts'), 'export const trusted = true;\n');
        git('add', 'scripts');
        git('commit', '--quiet', '--no-gpg-sign', '-m', 'closure');
        return { git, gitPath, commit: git('rev-parse', 'HEAD') };
    }

    it('returns the pinned bytes of a regular file and refuses a path that is not one', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-verified-read-')));
        try {
            const { gitPath, commit } = objectRepository(root);
            const read = verifiedObjectReader(root, gitPath);

            expect(read(commit, 'scripts/closure.ts')).toBe('export const trusted = true;\n');
            expect(() => read(commit, 'scripts')).toThrow(`scripts is not a regular file at ${commit}`);
            expect(() => read(commit, 'scripts/missing.ts')).toThrow('scripts/missing.ts is not a regular file');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuses forged bytes a lane planted under a real loose blob id', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-forged-blob-')));
        try {
            const { git, gitPath, commit } = objectRepository(root);
            const blob = git('rev-parse', `${commit}:scripts/closure.ts`);
            const forged = Buffer.from('export const trusted = false;\n');
            const loose = join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
            chmodSync(loose, 0o644);
            writeFileSync(loose, deflateSync(Buffer.concat([Buffer.from(`blob ${String(forged.length)}\0`), forged])));
            // The store now serves the forged bytes under the real id, which is what a lane can do.
            expect(git('show', `${commit}:scripts/closure.ts`)).toBe('export const trusted = false;');

            expect(() => verifiedObjectReader(root, gitPath)(commit, 'scripts/closure.ts')).toThrow(
                `blob object ${blob} hashes to`
            );
            const port = defaultPort({ primaryRoot: root, commonDir: join(root, '.git'), gitPath, ghPath: gitPath });
            expect(() => port.readOriginSource(commit, 'scripts/closure.ts')).toThrow(`blob object ${blob} hashes to`);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    function plantLoose(root: string, id: string, type: string, body: Buffer) {
        const loose = join(root, '.git', 'objects', id.slice(0, 2), id.slice(2));
        chmodSync(loose, 0o644);
        writeFileSync(loose, deflateSync(Buffer.concat([Buffer.from(`${type} ${String(body.length)}\0`), body])));
    }

    function forgedClosureTree(git: (...args: string[]) => string, root: string) {
        const forgedSource = join(root, 'forged.ts');
        writeFileSync(forgedSource, 'export const trusted = false;\n');
        const blob = git('hash-object', '-w', forgedSource);
        return { blob, entry: Buffer.concat([Buffer.from('100644 closure.ts\0'), Buffer.from(blob, 'hex')]) };
    }

    it('refuses forged bytes a lane planted under a real loose tree id', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-forged-tree-')));
        try {
            const { git, gitPath, commit } = objectRepository(root);
            const tree = git('rev-parse', `${commit}:scripts`);
            plantLoose(root, tree, 'tree', forgedClosureTree(git, root).entry);
            // The store now serves the forged tree under the real id, so the path resolves to other bytes.
            expect(git('show', `${commit}:scripts/closure.ts`)).toBe('export const trusted = false;');

            expect(() => verifiedObjectReader(root, gitPath)(commit, 'scripts/closure.ts')).toThrow(
                `tree object ${tree} hashes to`
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuses forged bytes a lane planted under a real loose commit id', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-forged-commit-')));
        try {
            const { git, gitPath, commit } = objectRepository(root);
            const writeTree = (entry: Buffer) => {
                const file = join(root, 'tree.bin');
                writeFileSync(file, entry);
                return git('hash-object', '-w', '-t', 'tree', file);
            };
            const forgedScripts = writeTree(forgedClosureTree(git, root).entry);
            const forgedRoot = writeTree(
                Buffer.concat([Buffer.from('40000 scripts\0'), Buffer.from(forgedScripts, 'hex')])
            );
            const original = git('cat-file', 'commit', commit);
            const forged = `${original.replace(/^tree [0-9a-f]+$/m, `tree ${forgedRoot}`)}\n`;
            plantLoose(root, commit, 'commit', Buffer.from(forged));
            // The store now serves a commit under the real id that names a different, real root tree.
            expect(git('show', `${commit}:scripts/closure.ts`)).toBe('export const trusted = false;');

            expect(() => verifiedObjectReader(root, gitPath)(commit, 'scripts/closure.ts')).toThrow(
                `commit object ${commit} hashes to`
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuses a repository whose objects are not sha1', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-sha256-read-')));
        try {
            const { gitPath, commit } = objectRepository(root, 'sha256');

            expect(() => verifiedObjectReader(root, gitPath)(commit, 'scripts/closure.ts')).toThrow(
                'repository object format is sha256; the launcher verifies only sha1 objects'
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('trustedSnapshotEnv', () => {
    const baseSnapshot = {
        commit: 'a'.repeat(40),
        sources: new Map<string, string>(),
        launcher: {
            primaryRoot: '/repo',
            commonDir: '/repo/.git',
            gitPath: '/usr/bin/git',
            ghPath: '/usr/local/bin/gh',
        },
    };

    it('includes dirname(pnpmPath) in PATH when pnpmPath is bound', () => {
        const pnpmDir = join(tmpdir(), 'homebrew-pnpm-bin');
        const env = trustedSnapshotEnv(
            {
                ...baseSnapshot,
                launcher: {
                    ...baseSnapshot.launcher,
                    pnpmPath: join(pnpmDir, 'pnpm'),
                },
            },
            { PATH: '/ignored/dir' }
        );
        const pathEntries = (env.PATH ?? '').split(delimiter);
        expect(pathEntries).toContain(pnpmDir);
        expect(pathEntries).not.toContain('/ignored/dir');
    });

    it('omits pnpm directory cleanly when pnpmPath is not bound', () => {
        const env = trustedSnapshotEnv(baseSnapshot, { PATH: '/ignored/dir' });
        expect(env.PATH).toBe(
            [
                ...new Set([
                    dirname(baseSnapshot.launcher.gitPath),
                    dirname(baseSnapshot.launcher.ghPath),
                    dirname(process.execPath),
                ]),
            ].join(delimiter)
        );
    });
});

describe('resolveTrustedLauncherBinding pnpmPath', () => {
    function makeLauncherFixture(includePnpm: boolean): { root: string; bin: string; pnpmPath?: string } {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-launcher-pnpm-')));
        const bin = join(root, 'bin');
        mkdirSync(bin);
        const realGit = resolveTrustedExecutable('git');
        spawnSync(realGit, ['init', '--quiet'], { cwd: root, encoding: 'utf8' });
        symlinkSync(realGit, join(bin, 'git'));
        for (const name of ['gh', 'ps']) {
            const executable = join(bin, name);
            writeFileSync(executable, '#!/bin/sh\nexit 0\n');
            chmodSync(executable, 0o755);
        }
        if (!includePnpm) {
            return { root, bin };
        }
        const pnpmDir = join(root, 'pnpm-cellar');
        mkdirSync(pnpmDir);
        const pnpmPath = join(pnpmDir, 'pnpm');
        writeFileSync(pnpmPath, '#!/bin/sh\nexit 0\n');
        chmodSync(pnpmPath, 0o755);
        symlinkSync(pnpmPath, join(bin, 'pnpm'));
        return { root, bin, pnpmPath: realpathSync(pnpmPath) };
    }

    it('resolves pnpmPath to realpath when pnpm is executable on PATH', () => {
        const fixture = makeLauncherFixture(true);
        try {
            const binding = resolveTrustedLauncherBinding(fixture.root, { PATH: fixture.bin }, 'deliver', 'darwin');
            expect(binding.pnpmPath).toBe(fixture.pnpmPath);
        } finally {
            rmSync(fixture.root, { recursive: true, force: true });
        }
    });

    it('leaves pnpmPath undefined when pnpm is absent from PATH', () => {
        const fixture = makeLauncherFixture(false);
        try {
            const binding = resolveTrustedLauncherBinding(fixture.root, { PATH: fixture.bin }, 'deliver', 'darwin');
            expect(binding.pnpmPath).toBeUndefined();
        } finally {
            rmSync(fixture.root, { recursive: true, force: true });
        }
    });
});
