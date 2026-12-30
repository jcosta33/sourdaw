import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { devNull } from 'node:os';
import { isAbsolute, join } from 'node:path';

import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_BOT_NODE_ID,
    AUTHOR_LOCK_REASON,
    GITHUB_HTTPS_REMOTE,
    REQUIRED_REPOSITORY,
    spawnCapture,
    spawnRun,
} from '../githubAppIdentity.ts';
import { withIsolatedReadGitTransport } from '../isolatedGitTransport.ts';
import {
    adoptionPathExists,
    assertAdoptedPullRequest,
    assertAdoptionParent,
    assertNoAdoptionGuardFailure,
    containsPath,
    fail,
    observeAdoptedPullRequest,
    readLaneAdoptionRecord,
    saveLaneAdoptionRecord,
    type AdoptionPort,
    type LaneAdoption,
    type LaneAdoptionIntent,
} from '../prContract.ts';
import { enableSharedWorktreeConfig, runSharedConfigWrite, sharedConfigWriteEnv } from '../sharedGitConfig.ts';
import { readRegisteredLaneStack } from '../stackedLanes.ts';

import type { PublishLanePort, TrustedPublishRuntime } from './contracts.ts';

function assertAdoptionCustody(
    lane: { path: string; branch: string },
    port: PublishLanePort,
    adoption: LaneAdoption,
    intent: LaneAdoptionIntent | undefined
): void {
    if (
        JSON.stringify(port.adoptionRecord?.(lane.branch)) !== JSON.stringify(adoption) ||
        JSON.stringify(port.adoptionIntent?.(lane.branch)) !== JSON.stringify(intent)
    ) {
        fail('adoption custody or publication intent changed');
    }
}

function assertAdoptionCheckout(lane: { path: string; branch: string }, port: PublishLanePort, head: string): void {
    const trees = port.worktrees().filter((tree) => tree.branch === lane.branch || tree.path === lane.path);
    if (
        trees.length !== 1 ||
        trees[0]?.branch !== lane.branch ||
        trees[0].path !== lane.path ||
        trees[0].lockReason !== AUTHOR_LOCK_REASON ||
        port.headSha(lane.path) !== head ||
        port.dirty(lane.path)
    ) {
        fail('adopted publication checkout ownership or head changed');
    }
}

function assertAdoptionRemote(
    lane: { path: string; branch: string },
    port: PublishLanePort,
    adoption: LaneAdoption,
    intent: LaneAdoptionIntent | undefined,
    head: string,
    requiredHead: string | undefined,
    observe: NonNullable<PublishLanePort['observeAdoption']>
): string {
    const remote = port.remoteBranchSha(lane.branch);
    if (
        remote.kind !== 'present' ||
        (requiredHead !== undefined && remote.sha !== requiredHead) ||
        (remote.sha !== adoption.pullRequest.head && !(intent !== undefined && remote.sha === head))
    ) {
        fail('adopted remote head differs from its frozen source or exact intended successor');
    }
    assertAdoptedPullRequest(observe(adoption.pullRequest.number), adoption.pullRequest, remote.sha);
    const existing = port.existingOpenPullRequest(lane.branch);
    if (
        existing?.number !== adoption.pullRequest.number ||
        existing.baseRefName !== adoption.pullRequest.base ||
        existing.headRefOid !== remote.sha
    ) {
        fail('adopted pull request disappeared or changed; refusing create fallback');
    }
    return remote.sha;
}

function assertAdoptionPublicationCurrent(
    lane: { path: string; branch: string },
    port: PublishLanePort,
    adoption: LaneAdoption,
    intent: LaneAdoptionIntent | undefined,
    head: string,
    requiredHead: string | undefined,
    observe: NonNullable<PublishLanePort['observeAdoption']>
): string {
    assertAdoptionCustody(lane, port, adoption, intent);
    assertAdoptionCheckout(lane, port, head);
    return assertAdoptionRemote(lane, port, adoption, intent, head, requiredHead, observe);
}

/** An adopted branch has one immutable successor intent and never falls back to PR creation. */
export function prepareAdoptedPublication(
    lane: { path: string; branch: string },
    head: string,
    port: PublishLanePort
): { bind: () => PublishLanePort } | undefined {
    const adoption = port.adoptionRecord?.(lane.branch);
    let intent = port.adoptionIntent?.(lane.branch);
    if (adoption === undefined) {
        if (intent !== undefined) {
            fail('orphaned adoption publication intent');
        }
        return undefined;
    }
    if (
        adoption.lanePath !== lane.path ||
        adoption.pullRequest.branch !== lane.branch ||
        adoption.pullRequest.repository !== REQUIRED_REPOSITORY ||
        adoption.pullRequest.authorId !== AUTHOR_BOT_NODE_ID ||
        head === adoption.pullRequest.head ||
        port.observeAdoption === undefined ||
        port.saveAdoptionIntent === undefined
    ) {
        fail('adopted publication requires its exact owned lane and a successor head');
    }
    const rewrites = port.objectStoreRewrites(lane.path);
    if (rewrites.graftsFile !== undefined || rewrites.replaceRefs !== 0) {
        fail('adopted publication refuses rewritten object history');
    }
    if (!port.isAncestor(adoption.pullRequest.head, head, lane.path)) {
        fail('adopted successor must retain the original source head');
    }
    const planned: LaneAdoptionIntent = {
        version: 1,
        kind: 'present-pr-publication',
        nonce: adoption.nonce,
        oldHead: adoption.pullRequest.head,
        head,
    };
    if (intent !== undefined && JSON.stringify(intent) !== JSON.stringify(planned)) {
        fail('adoption already binds a different successor publication');
    }
    const observe = port.observeAdoption;
    const save = port.saveAdoptionIntent;
    const check = (requiredHead?: string): string =>
        assertAdoptionPublicationCurrent(lane, port, adoption, intent, head, requiredHead, observe);
    check();
    const afterWrite = (operation: () => void): void => {
        try {
            operation();
            check(head);
        } catch (error) {
            throw new Error(
                'adopted PR publication may be partial; preserve its immutable intent and replay only this exact head',
                { cause: error }
            );
        }
    };
    return {
        bind: () => {
            check();
            if (intent === undefined) {
                save(lane.branch, planned);
                intent = planned;
            }
            check();
            return {
                ...port,
                push: (path, branch, target) => {
                    if (path !== lane.path || branch !== lane.branch || target !== head) {
                        fail('adopted publication target changed');
                    }
                    const remoteHead = check();
                    if (remoteHead === head) {
                        return;
                    }
                    afterWrite(() => port.push(path, branch, target));
                },
                ensureModelLabel: (model) => {
                    check(head);
                    afterWrite(() => port.ensureModelLabel(model));
                },
                createPullRequest: () => fail('adopted publication can only update the original pull request'),
                updatePullRequest: (number, content) => {
                    check(head);
                    if (number !== adoption.pullRequest.number) {
                        fail('adopted publication PR number changed');
                    }
                    afterWrite(() => port.updatePullRequest(number, content));
                },
                applyPullRequestMetadata: (number, plan) => {
                    check(head);
                    if (number !== adoption.pullRequest.number) {
                        fail('adopted metadata PR number changed');
                    }
                    afterWrite(() => port.applyPullRequestMetadata(number, plan));
                },
            };
        },
    };
}

/** Only data may be checked out: neither repository hooks, monitors nor content filters may run. */
function adoptionGitOptions(gitPath: string, directory: string, env: NodeJS.ProcessEnv): string[] {
    const options = [
        '-c',
        `core.hooksPath=${devNull}`,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'submodule.recurse=false',
        '-c',
        'core.sparseCheckout=false',
    ];
    const names = spawnCapture(gitPath, [...options, 'config', '--null', '--name-only', '--list'], {
        cwd: directory,
        env,
    }).split('\0');
    const drivers = new Set<string>();
    for (const name of names) {
        if (!/^filter\..+\.(clean|smudge|process|required)$/i.test(name)) {
            continue;
        }
        if (/[\r\n]/.test(name)) {
            fail('adoption refuses a malformed content filter configuration');
        }
        drivers.add(name.slice('filter.'.length, name.lastIndexOf('.')));
    }
    for (const driver of drivers) {
        for (const operation of ['clean', 'smudge', 'process']) {
            options.push('-c', `filter.${driver}.${operation}=`);
        }
        options.push('-c', `filter.${driver}.required=false`);
    }
    return options;
}

function adoptionBirthMessage(record: LaneAdoption): string {
    return `sourdaw: present PR adoption ${record.pullRequest.id} ${record.nonce}`;
}

export function localAdoptionPort(runtime: TrustedPublishRuntime, env: NodeJS.ProcessEnv): AdoptionPort {
    const primaryRoot = runtime.primaryRoot;
    const sourceCommit = runtime.originCommit;
    const git = (args: string[], directory = primaryRoot) =>
        spawnCapture(runtime.gitPath, [...adoptionGitOptions(runtime.gitPath, directory, env), ...args], {
            cwd: directory,
            env,
        });
    const run = (args: string[], directory = primaryRoot, runEnv = env) =>
        spawnRun(runtime.gitPath, [...adoptionGitOptions(runtime.gitPath, directory, runEnv), ...args], {
            cwd: directory,
            env: runEnv,
        });
    const observe = (pr: number) =>
        observeAdoptedPullRequest(pr, REQUIRED_REPOSITORY, AUTHOR_BOT_NODE_ID, (args) =>
            spawnCapture(runtime.ghPath, args, { cwd: primaryRoot, env })
        );
    return {
        primaryRoot,
        sourceCommit,
        repository: REQUIRED_REPOSITORY,
        authorId: AUTHOR_BOT_NODE_ID,
        lockReason: AUTHOR_LOCK_REASON,
        observe,
        receipt: (branch) => readLaneAdoptionRecord(primaryRoot, branch),
        save: (record) => saveLaneAdoptionRecord(primaryRoot, record.pullRequest.branch, record),
        assertSafe: (branch) => {
            assertAdoptionParent(join(primaryRoot, '.agents'));
            assertAdoptionParent(join(primaryRoot, '.agents', 'worktrees'));
            const common = realpathSync(join(primaryRoot, '.git'));
            if (
                adoptionPathExists(join(common, 'info', 'grafts')) ||
                git(['for-each-ref', '--format=%(refname)', 'refs/replace/']) !== ''
            ) {
                fail('adoption refuses grafts or replacement objects');
            }
            if (readRegisteredLaneStack(primaryRoot, branch, (args) => git(args)) !== undefined) {
                fail('adoption cannot replace retained stack provenance');
            }
            if (readLaneAdoptionRecord(primaryRoot, branch, true) !== undefined) {
                fail('adoption publication already began; use exact lane:publish replay');
            }
            assertNoAdoptionGuardFailure(primaryRoot, branch);
        },
        branch: (branch) => git(['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`]),
        birth: (record) => {
            const path = join(primaryRoot, '.git', 'logs', 'refs', 'heads', record.pullRequest.branch);
            if (!adoptionPathExists(path)) {
                return false;
            }
            const [first] = readFileSync(path, 'utf8').split('\n');
            return (
                first !== undefined &&
                first.startsWith(`${'0'.repeat(40)} ${record.pullRequest.head} `) &&
                first.endsWith(`\t${adoptionBirthMessage(record)}`)
            );
        },
        pathExists: adoptionPathExists,
        worktrees: () =>
            git(['worktree', 'list', '--porcelain', '-z'])
                .split('\0\0')
                .filter(Boolean)
                .map((entry) => {
                    const fields = entry.split('\0');
                    const field = (prefix: string) =>
                        fields.find((value) => value.startsWith(prefix))?.slice(prefix.length) ?? '';
                    return {
                        path: field('worktree '),
                        branch: field('branch refs/heads/'),
                        head: field('HEAD '),
                        lock: field('locked '),
                    };
                }),
        ...adoptionReservationPort(primaryRoot, git, run, observe),
        ...adoptionCheckoutPort(primaryRoot, git, run, (args, directory) =>
            run(args, directory, sharedConfigWriteEnv(env))
        ),
        now: () => new Date().toISOString(),
        nonce: randomUUID,
        log: console.log,
    };
}

type AdoptionGit = (args: string[], directory?: string) => string;

type AdoptionRun = (args: string[], directory?: string) => void;

function adoptionReservationPort(
    primaryRoot: string,
    git: AdoptionGit,
    run: AdoptionRun,
    observe: AdoptionPort['observe']
): Pick<AdoptionPort, 'reserve' | 'add'> {
    return {
        reserve: (record) => {
            const fetchedHead = withIsolatedReadGitTransport(
                { capture: (args) => git(args), run: (args) => run(args) },
                (transport) => {
                    transport.run([
                        'fetch',
                        '--no-tags',
                        GITHUB_HTTPS_REMOTE,
                        `refs/heads/${record.pullRequest.branch}`,
                    ]);
                    return transport.capture(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
                }
            );
            if (fetchedHead !== record.pullRequest.head) {
                fail('adopted branch moved during fetch');
            }
            assertAdoptedPullRequest(observe(record.pullRequest.number), record.pullRequest, record.pullRequest.head);
            run([
                '-c',
                `user.name=${AUTHOR_BOT_COMMIT_NAME}`,
                '-c',
                `user.email=${AUTHOR_BOT_COMMIT_EMAIL}`,
                'update-ref',
                '--create-reflog',
                '-m',
                adoptionBirthMessage(record),
                `refs/heads/${record.pullRequest.branch}`,
                record.pullRequest.head,
                '0'.repeat(40),
            ]);
        },
        add: (record) => {
            const parent = join(primaryRoot, '.agents', 'worktrees');
            try {
                mkdirSync(parent);
            } catch (error) {
                if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
                    throw error;
                }
            }
            assertAdoptionParent(parent);
            // Git accepts an existing empty directory. Reserve this destination ourselves
            // so an empty foreign path cannot silently become the adopted checkout.
            mkdirSync(record.lanePath);
            run([
                'worktree',
                'add',
                '--no-checkout',
                '--lock',
                '--reason',
                AUTHOR_LOCK_REASON,
                record.lanePath,
                record.pullRequest.branch,
            ]);
            run(['read-tree', '-mu', 'HEAD'], record.lanePath);
        },
    };
}

function adoptionCheckoutPort(
    primaryRoot: string,
    git: AdoptionGit,
    run: AdoptionRun,
    runShared: AdoptionRun
): Pick<AdoptionPort, 'assertCheckout' | 'clean' | 'identity' | 'stamp' | 'model' | 'saveModel'> {
    return {
        assertCheckout: (record) => {
            const path = record.lanePath;
            const common = git(['rev-parse', '--git-common-dir'], path);
            if (
                realpathSync(path) !== path ||
                realpathSync(isAbsolute(common) ? common : join(path, common)) !==
                    realpathSync(join(primaryRoot, '.git')) ||
                git(['symbolic-ref', '--quiet', '--short', 'HEAD'], path) !== record.pullRequest.branch ||
                git(['rev-parse', '--verify', 'HEAD^{commit}'], path) !== record.pullRequest.head
            ) {
                fail('adoption checkout identity or common repository changed');
            }
        },
        clean: (path) => {
            const modules = join(path, 'node_modules');
            if (adoptionPathExists(modules) && !containsPath(path, realpathSync(modules))) {
                fail('adoption node_modules redirects to another checkout');
            }
            return git(['status', '--porcelain=v1', '--untracked-files=all'], path) === '';
        },
        identity: (path) =>
            git(['config', '--local', '--default=', '--get', 'extensions.worktreeConfig'], path) === 'true' &&
            git(['config', '--worktree', '--get', '--default', '', 'user.email'], path) === AUTHOR_BOT_COMMIT_EMAIL &&
            git(['config', '--worktree', '--get', '--default', '', 'user.name'], path) === AUTHOR_BOT_COMMIT_NAME &&
            git(['config', '--worktree', '--get', '--default', '', 'commit.gpgsign'], path) === 'false',
        stamp: (path) => {
            enableSharedWorktreeConfig(
                () => git(['config', '--local', '--default=', '--get', 'extensions.worktreeConfig'], path),
                () => runShared(['config', 'extensions.worktreeConfig', 'true'], path)
            );
            const identity: [string, string][] = [
                ['user.name', AUTHOR_BOT_COMMIT_NAME],
                ['user.email', AUTHOR_BOT_COMMIT_EMAIL],
                ['commit.gpgsign', 'false'],
            ];
            for (const [key, value] of identity) {
                run(['config', '--worktree', key, value], path);
            }
        },
        model: (branch) => git(['config', '--get', '--default', '', `branch.${branch}.sourdaw-author-model`]),
        saveModel: (branch, model) =>
            runSharedConfigWrite(() => runShared(['config', `branch.${branch}.sourdaw-author-model`, model])),
    };
}
