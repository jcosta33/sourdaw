import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { authenticateConfirmReviewer } from '../confirmReviewRepairs.ts';
import { DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS } from '../deliverLedgerMeasurement.ts';
import {
    AUTHOR_BOT_NODE_ID,
    ORCHESTRATOR_USER_NODE_ID,
    authenticateOrchestrator,
    isHistoricalMergerActor,
    isOrchestratorUserNodeId,
    TRACKER_AUTHOR_MINT_PERMISSIONS,
    isAuthorBotNodeId,
    AUTHOR_MINT_PERMISSIONS,
    CLEANUP_MINT_PERMISSIONS,
    PUBLISH_AUTHOR_MINT_PERMISSIONS,
    PUBLISH_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    GITHUB_HTTPS_REMOTE,
    REVIEWER_BOT_NODE_ID,
    REVIEWER_MINT_PERMISSIONS,
    CONFIRM_REVIEWER_MINT_PERMISSIONS,
    assertRequiredRepository,
    assertTrustedExecutingBlob,
    assertTrustedImportClosure,
    authenticatePublishingAuthor,
    authenticateRole,
    authenticateTrackerAuthor,
    createGhSession,
    gitAuthenticatedArgs,
    gitCredentialHelperPath,
    gitCredentialHelperValue,
    githubChildEnv,
    posixSingleQuote,
    githubAuthorizationGitEnv,
    isReviewerBotNodeId,
    loadRoleCredentials,
    mintInstallationToken,
    originMainBlob,
    parseDotenv,
    parseGraphqlResponse,
    resolvePrimaryRoot,
    spawnCapture,
    spawnCaptureBytes,
    withConnectionRetry,
    authorWorkflowWriteRequired,
    type FileReader,
    type GitHubJsonClient,
    spawnRun,
} from '../githubAppIdentity.ts';
import { TRUSTED_GH_PATH_ENV, TRUSTED_GIT_PATH_ENV } from '../prContract.ts';
import { createIsolatedGitDirectory, releaseIsolatedGitDirectory } from '../tokenBearingChildPlacement.ts';
import { snapshotImportSpecifiers } from '../trusted-github/import-scan.ts';

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const PUBLISHING_HEAD = 'a'.repeat(40);
const PUBLISHING_BASE = 'b'.repeat(40);
const RENAMED_AUTHOR_LOGIN = 'hplovecraft208[bot]';
const RENAMED_REVIEWER_LOGIN = 'tmckenna1611[bot]';

describe('orchestrator authentication', () => {
    it('uses stored github.com authentication and verifies the user in an isolated session', async () => {
        const parent = {
            PATH: '/usr/bin',
            GH_TOKEN: 'hostile',
            GH_HOST: 'evil.test',
            GH_CONFIG_DIR: '/evil',
            GITHUB_TOKEN: 'hostile',
            GIT_CONFIG_COUNT: '1',
            NODE_OPTIONS: '--require evil',
        };
        let verifiedConfigDir = '';
        const authentication = await authenticateOrchestrator({
            env: parent,
            capture: (command, args, options) => {
                expect(command).toBe('gh');
                if (args[0] === 'auth') {
                    expect(args).toEqual(['auth', 'token', '--hostname', 'github.com', '--user', 'jcosta33']);
                    for (const key of Object.keys(parent).filter(
                        (key) => key !== 'PATH' && key !== 'GIT_CONFIG_COUNT'
                    )) {
                        expect(options.env[key]).toBeUndefined();
                    }
                    // The inherited count is replaced by the helper's own repository-program overrides.
                    expect(options.env.GIT_CONFIG_COUNT).toBe('12');
                    return 'stored-token';
                }
                expect(args).toEqual(['api', '--hostname', 'github.com', 'user']);
                expect(options.env.GH_TOKEN).toBe('stored-token');
                expect(options.env.GH_CONFIG_DIR).not.toBe('/evil');
                verifiedConfigDir = options.env.GH_CONFIG_DIR ?? '';
                expect(existsSync(verifiedConfigDir)).toBe(true);
                return JSON.stringify({ type: 'User', node_id: ORCHESTRATOR_USER_NODE_ID, login: 'renamed-user' });
            },
        });
        expect(authentication.minted.actorNodeId).toBe(ORCHESTRATOR_USER_NODE_ID);
        authentication.session.dispose();
        expect(existsSync(verifiedConfigDir)).toBe(false);
        expect(parent.GH_TOKEN).toBe('hostile');
    });

    it.each([
        { type: 'User', node_id: 'foreign-user' },
        { type: 'Bot', node_id: ORCHESTRATOR_USER_NODE_ID },
    ])('rejects wrong identity or actor type and disposes its session: %j', async (actor) => {
        let configDir = '';
        await expect(
            authenticateOrchestrator({
                capture: (_command, args, options) => {
                    if (args[0] === 'auth') {
                        return 'stored-token';
                    }
                    configDir = options.env.GH_CONFIG_DIR ?? '';
                    return JSON.stringify(actor);
                },
            })
        ).rejects.toThrow(/orchestrator/);
        expect(configDir).not.toBe('');
        expect(existsSync(configDir)).toBe(false);
    });

    it('disposes the session and hides credential-provider errors', async () => {
        let configDir = '';
        await expect(
            authenticateOrchestrator({
                capture: (_command, args, options) => {
                    if (args[0] === 'auth') {
                        return 'stored-token';
                    }
                    configDir = options.env.GH_CONFIG_DIR ?? '';
                    throw new Error('stored-token');
                },
            })
        ).rejects.toThrow('cannot verify orchestrator authentication');
        expect(existsSync(configDir)).toBe(false);
        await expect(
            authenticateOrchestrator({
                capture: () => {
                    throw new Error('secret-token');
                },
            })
        ).rejects.toThrow('cannot read stored orchestrator authentication');
    });

    it('pins user identity and historical merger identity together with actor type', () => {
        expect(isOrchestratorUserNodeId(ORCHESTRATOR_USER_NODE_ID)).toBe(true);
        expect(isOrchestratorUserNodeId(AUTHOR_BOT_NODE_ID)).toBe(false);
        expect(isHistoricalMergerActor(AUTHOR_BOT_NODE_ID, 'Bot')).toBe(true);
        expect(isHistoricalMergerActor(ORCHESTRATOR_USER_NODE_ID, 'User')).toBe(true);
        expect(isHistoricalMergerActor(AUTHOR_BOT_NODE_ID, 'User')).toBe(false);
        expect(isHistoricalMergerActor(ORCHESTRATOR_USER_NODE_ID, 'Bot')).toBe(false);
        expect(isHistoricalMergerActor(REVIEWER_BOT_NODE_ID, 'Bot')).toBe(false);
        expect(isHistoricalMergerActor(undefined, undefined)).toBe(false);
    });
});

const authorFile = `SOURDAW_GITHUB_APP_ID=4650613
SOURDAW_GITHUB_APP_INSTALLATION_ID=154969409
SOURDAW_GITHUB_APP_PRIVATE_KEY_FILE=.env.sourdaw-author.pem
`;

function files(overrides: Record<string, string> = {}): FileReader {
    const tree: Record<string, string> = {
        '/repo/.env.sourdaw-author': authorFile,
        '/repo/.env.sourdaw-author.pem': pem,
        '/repo/.env.sourdaw-reviewer': `SOURDAW_GITHUB_APP_ID=4650634
SOURDAW_GITHUB_APP_INSTALLATION_ID=154970590
SOURDAW_GITHUB_APP_PRIVATE_KEY="${pem.replaceAll('\n', '\\n')}"
`,
        '/repo/.env': `SOURDAW_GITHUB_APP_PRIVATE_KEY=shared-secret
GH_TOKEN=parent-token
`,
        '/lane/.env.sourdaw-author': 'SOURDAW_GITHUB_APP_ID=should-not-load\n',
        ...overrides,
    };
    return (path) => {
        const contents = tree[path];
        if (contents === undefined) {
            throw new Error(`ENOENT ${path}`);
        }
        return contents;
    };
}

function mintClient(input: {
    login: string;
    actorNodeId?: string;
    permissions: Record<string, string>;
    token?: string;
    appStatus?: number;
    actorStatus?: number;
    mintStatus?: number;
}): {
    requests: Array<{ url: string; body?: string; authorization?: string }>;
    request: GitHubJsonClient;
} {
    const requests: Array<{ url: string; body?: string; authorization?: string }> = [];
    return {
        requests,
        request: async (url, init) => {
            requests.push({ url, body: init.body, authorization: init.headers.Authorization });
            if (url.includes('/access_tokens')) {
                return {
                    status: input.mintStatus ?? 201,
                    body: { token: input.token ?? 'ghs_minted', permissions: input.permissions },
                };
            }
            if (url.endsWith('/app')) {
                return { status: input.appStatus ?? 200, body: { slug: input.login.replace('[bot]', '') } };
            }
            return {
                status: input.actorStatus ?? 200,
                body: {
                    login: input.login,
                    node_id:
                        input.actorNodeId ??
                        (input.login === RENAMED_AUTHOR_LOGIN ? AUTHOR_BOT_NODE_ID : REVIEWER_BOT_NODE_ID),
                    type: 'Bot',
                },
            };
        },
    };
}

function publishingCapture(diff: string, onDiff?: () => void) {
    return (_command: string, args: string[]) => {
        if (args[0] === 'rev-parse') {
            return `${PUBLISHING_HEAD}\n`;
        }
        onDiff?.();
        return diff;
    };
}

function runCredentialHelper(helperPath: string, action: string, input: string): string {
    const result = spawnSync(helperPath, [action], { encoding: 'utf8', input });
    if (result.error !== undefined) {
        throw result.error;
    }
    expect(result.status).toBe(0);
    return result.stdout;
}

describe('dotenv and role files', () => {
    it('loads only the author file from the primary root', () => {
        const read = files();
        const reads: string[] = [];
        const credentials = loadRoleCredentials('/repo', 'author', (path) => {
            reads.push(path);
            return read(path);
        });
        expect(reads).toEqual(['/repo/.env.sourdaw-author', '/repo/.env.sourdaw-author.pem']);
        expect(credentials.appId).toBe('4650613');
        expect(credentials.privateKey.includes('BEGIN')).toBe(true);
    });

    it('loads only the reviewer file from the primary root', () => {
        const reads: string[] = [];
        loadRoleCredentials('/repo', 'reviewer', (path) => {
            reads.push(path);
            return files()(path);
        });
        expect(reads.some((path) => path.endsWith('.env.sourdaw-reviewer'))).toBe(true);
        expect(reads.some((path) => path.endsWith('.env.sourdaw-author'))).toBe(false);
        expect(reads.some((path) => path.endsWith('/.env'))).toBe(false);
    });

    it('ignores a worktree-local author file', () => {
        const reads: string[] = [];
        loadRoleCredentials('/repo', 'author', (path) => {
            reads.push(path);
            return files()(path);
        });
        expect(reads).not.toContain('/lane/.env.sourdaw-author');
    });

    it('parses quoted escaped newlines', () => {
        expect(parseDotenv('SOURDAW_GITHUB_APP_PRIVATE_KEY="a\\nb"').SOURDAW_GITHUB_APP_PRIVATE_KEY).toBe('a\nb');
    });

    it('fails when the author credentials file is missing', () => {
        expect(() =>
            loadRoleCredentials('/repo', 'author', () => {
                throw new Error('ENOENT');
            })
        ).toThrow(/missing author credentials/);
    });

    it('fails when the author credentials file is incomplete', () => {
        expect(() =>
            loadRoleCredentials('/repo', 'author', files({ '/repo/.env.sourdaw-author': 'SOURDAW_GITHUB_APP_ID=1\n' }))
        ).toThrow(/missing SOURDAW_GITHUB_APP_ID/);
    });

    it('fails when the private key file is unreadable', () => {
        expect(() =>
            loadRoleCredentials('/repo', 'author', (path) => {
                if (path.endsWith('.pem')) {
                    throw new Error('ENOENT');
                }
                return files()(path);
            })
        ).toThrow(/unreadable/);
    });
});

describe('GraphQL envelopes', () => {
    it.each(['[]', 'null', '{"errors":{}}', '{"data":{},"errors":[]}', '{}'])(
        'rejects malformed envelopes: %s',
        (response) => {
            expect(() => parseGraphqlResponse(response, 'GraphQL query')).toThrow(/invalid GraphQL envelope/i);
        }
    );
});

describe('installation mint', () => {
    it.each([
        ['workflow file', '.github/workflows/health-gates.yml\0', true],
        ['workflow file containing a newline', '.github/workflows/nightly\ncheck.yml\0', true],
        ['lookalike directory', '.github/workflows-disabled/health-gates.yml\0', false],
        ['workflow directory itself', '.github/workflows\0', false],
        ['parent traversal lookalike', '.github/workflows/../CODEOWNERS\0', false],
        ['leading-dot lookalike', './.github/workflows/health-gates.yml\0', false],
    ])('detects an exact committed %s before mint', (_case, diff, expected) => {
        const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];

        expect(
            authorWorkflowWriteRequired('/lane', PUBLISHING_BASE, 'HEAD', (command, args, cwd) => {
                calls.push({ command, args, cwd });
                return diff;
            })
        ).toBe(expected);
        expect(calls).toEqual([
            {
                command: 'git',
                args: [
                    'diff',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--name-only',
                    '--no-renames',
                    '-z',
                    `${PUBLISHING_BASE}...HEAD`,
                    '--',
                ],
                cwd: '/lane',
            },
        ]);
    });

    it('rejects a non-NUL-terminated committed-path result', () => {
        expect(() =>
            authorWorkflowWriteRequired('/lane', PUBLISHING_BASE, 'HEAD', () => '.github/workflows/health-gates.yml')
        ).toThrow(/NUL-terminated/);
    });

    it('keeps an ordinary lane on the ordinary mint despite hostile inherited Git routing', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-workflow-auth-'));
        const ordinary = join(root, 'ordinary');
        const hostile = join(root, 'hostile');
        const git = (repository: string, args: string[]): string => {
            const env = { ...process.env };
            delete env.GIT_DIR;
            delete env.GIT_WORK_TREE;
            const result = spawnSync('git', args, { cwd: repository, env, encoding: 'utf8', shell: false });
            if (result.error !== undefined) {
                throw result.error;
            }
            expect(result.status, result.stderr).toBe(0);
            return result.stdout.trim();
        };
        const repository = (path: string, changedPath: string): string => {
            mkdirSync(path, { recursive: true });
            git(path, ['init', '-b', 'main']);
            git(path, ['config', 'user.name', 'Fixture']);
            git(path, ['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(path, 'base.txt'), 'base\n');
            git(path, ['add', 'base.txt']);
            git(path, ['commit', '--no-gpg-sign', '-m', 'chore: base']);
            const baseSha = git(path, ['rev-parse', 'HEAD']);
            git(path, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
            const target = join(path, changedPath);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, 'change\n');
            git(path, ['add', '--', changedPath]);
            git(path, ['commit', '--no-gpg-sign', '-m', 'test: lane change']);
            return baseSha;
        };

        try {
            const ordinaryBase = repository(ordinary, 'scripts/publishLane.ts');
            repository(hostile, '.github/workflows/hostile.yml');
            const { requests, request } = mintClient({
                login: RENAMED_AUTHOR_LOGIN,
                permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
            });
            const auth = await authenticatePublishingAuthor({
                primaryRoot: '/repo',
                lane: { path: ordinary, branch: 'agent/12/ordinary' },
                baseSha: ordinaryBase,
                readFile: files(),
                request,
                env: {
                    PATH: process.env.PATH,
                    GIT_DIR: join(hostile, '.git'),
                    GIT_WORK_TREE: hostile,
                },
            });

            try {
                expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
                    permissions: PUBLISH_AUTHOR_MINT_PERMISSIONS,
                });
                expect(requests[0]?.body).not.toContain('workflows');
            } finally {
                auth.session.dispose();
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('classifies against the fetched base instead of stale workflow history', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-workflow-base-'));
        const git = (args: string[]): string =>
            spawnCapture('git', args, { cwd: repository, env: githubAuthorizationGitEnv(), trim: false }).trim();
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            git(['add', 'base.txt']);
            git(['commit', '--no-gpg-sign', '-m', 'chore: base']);
            const staleBase = git(['rev-parse', 'HEAD']);
            mkdirSync(join(repository, '.github/workflows'), { recursive: true });
            writeFileSync(join(repository, '.github/workflows/gate.yml'), 'name: gate\n');
            git(['add', '.github/workflows/gate.yml']);
            git(['commit', '--no-gpg-sign', '-m', 'ci: add gate']);
            const fetchedBase = git(['rev-parse', 'HEAD']);
            writeFileSync(join(repository, 'lane.txt'), 'ordinary\n');
            git(['add', 'lane.txt']);
            git(['commit', '--no-gpg-sign', '-m', 'fix: ordinary lane']);
            const headSha = git(['rev-parse', 'HEAD']);

            expect(authorWorkflowWriteRequired(repository, staleBase, headSha)).toBe(true);
            expect(authorWorkflowWriteRequired(repository, fetchedBase, headSha)).toBe(false);
        } finally {
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('sterilizes inherited Git and GitHub authority for authorization-only reads', () => {
        const env = githubAuthorizationGitEnv({
            PATH: '/usr/bin',
            GIT_DIR: '/hostile/.git',
            GIT_WORK_TREE: '/hostile',
            GIT_CONFIG_COUNT: '1',
            GIT_EXTERNAL_DIFF: '/hostile/diff',
            GH_TOKEN: 'personal',
            GITHUB_TOKEN: 'actions',
            SOURDAW_GITHUB_APP_PRIVATE_KEY: 'secret',
            SSH_AUTH_SOCK: '/tmp/agent.sock',
            NODE_OPTIONS: '--import=/hostile/preload.mjs',
            NODE_PATH: '/hostile/modules',
        });

        expect(env).toMatchObject({
            PATH: '/usr/bin',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
            GIT_SSH_COMMAND: '/usr/bin/false',
            GIT_SSH: '/usr/bin/false',
            GCM_INTERACTIVE: 'never',
        });
        expect(env.GIT_DIR).toBeUndefined();
        expect(env.GIT_WORK_TREE).toBeUndefined();
        expect(env.GIT_EXTERNAL_DIFF).toBeUndefined();
        expect(env.GH_TOKEN).toBeUndefined();
        expect(env.GITHUB_TOKEN).toBeUndefined();
        expect(env.SOURDAW_GITHUB_APP_PRIVATE_KEY).toBeUndefined();
        expect(env.SSH_AUTH_SOCK).toBeUndefined();
        expect(env.NODE_OPTIONS).toBeUndefined();
        expect(env.NODE_PATH).toBeUndefined();
    });

    it('uses the launcher-resolved Git path instead of a child PATH command', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-git-path-'));
        const hostileBin = join(root, 'hostile');
        const hostileMarker = join(root, 'hostile-entered');
        const trustedGit = join(root, 'trusted-git');
        try {
            mkdirSync(hostileBin);
            writeFileSync(
                join(hostileBin, 'git'),
                `#!/bin/sh\nprintf entered > ${JSON.stringify(hostileMarker)}\nexit 91\n`
            );
            chmodSync(join(hostileBin, 'git'), 0o700);
            writeFileSync(trustedGit, '#!/bin/sh\nprintf trusted\n');
            chmodSync(trustedGit, 0o700);

            expect(
                spawnCapture('git', [], {
                    env: { PATH: hostileBin, SOURDAW_TRUSTED_GIT_PATH: trustedGit },
                })
            ).toBe('trusted');
            expect(existsSync(hostileMarker)).toBe(false);
            expect(() =>
                spawnCapture('git', [], {
                    env: { PATH: hostileBin, SOURDAW_TRUSTED_GIT_PATH: 'relative/git' },
                })
            ).toThrow(/trusted git executable path is not absolute/);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('requests workflows write only when the publishing lane changes a workflow', async () => {
        const order: string[] = [];
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write', issues: 'write', workflows: 'write' },
        });
        const auth = await authenticatePublishingAuthor({
            primaryRoot: '/repo',
            lane: { path: '/lane', branch: 'agent/12/workflow' },
            baseSha: PUBLISHING_BASE,
            readFile: files(),
            request: async (url, init) => {
                order.push(url.includes('/access_tokens') ? 'mint' : 'identity');
                return request(url, init);
            },
            env: {},
            capture: publishingCapture('.github/workflows/health-gates.yml\0', () => order.push('diff')),
        });
        try {
            expect(order[0]).toBe('diff');
            expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
                permissions: PUBLISH_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
            });
        } finally {
            auth.session.dispose();
        }
    });

    it('keeps ordinary publishing lanes on the least-privilege publish mint', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
        });
        const auth = await authenticatePublishingAuthor({
            primaryRoot: '/repo',
            lane: { path: '/lane', branch: 'agent/12/ordinary' },
            baseSha: PUBLISHING_BASE,
            readFile: files(),
            request,
            env: {},
            capture: publishingCapture('scripts/publishLane.ts\0'),
        });
        try {
            expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
                permissions: PUBLISH_AUTHOR_MINT_PERMISSIONS,
            });
            expect(requests[0]?.body).not.toContain('workflows');
        } finally {
            auth.session.dispose();
        }
    });

    it('scopes the publish mint to the author set plus issues write only', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
        });
        await mintInstallationToken({
            appId: '4650613',
            installationId: '1',
            privateKey: pem,
            permissions: PUBLISH_AUTHOR_MINT_PERMISSIONS,
            expectedActorNodeId: AUTHOR_BOT_NODE_ID,
            request,
        });
        expect(PUBLISH_AUTHOR_MINT_PERMISSIONS).toEqual({
            ...AUTHOR_MINT_PERMISSIONS,
            issues: 'write',
        });
        expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
            permissions: PUBLISH_AUTHOR_MINT_PERMISSIONS,
        });
        expect(requests[0]?.body).not.toContain('administration');
        expect(requests[0]?.body).not.toContain('workflows');
    });

    it('scopes the ledger-measurement dispatch mint to actions and contents write only', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { actions: 'write', contents: 'write' },
        });
        await mintInstallationToken({
            appId: '4650613',
            installationId: '1',
            privateKey: pem,
            permissions: DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS,
            expectedActorNodeId: AUTHOR_BOT_NODE_ID,
            request,
        });
        expect(DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS).toEqual({ actions: 'write', contents: 'write' });
        expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
            permissions: DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS,
        });
    });

    it.each([
        ['missing', { contents: 'write' }, '<missing>'],
        ['read only', { actions: 'read', contents: 'write' }, 'read'],
    ])(
        'refuses a ledger-measurement dispatch mint whose actions permission is %s',
        async (_label, permissions, granted) => {
            const { request } = mintClient({ login: RENAMED_AUTHOR_LOGIN, permissions });
            await expect(
                mintInstallationToken({
                    appId: '4650613',
                    installationId: '1',
                    privateKey: pem,
                    permissions: DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS,
                    expectedActorNodeId: AUTHOR_BOT_NODE_ID,
                    request,
                })
            ).rejects.toThrow(
                `installation token actions is ${granted}; deliver needs actions: write to dispatch ledger-measurement.yml`
            );
        }
    );

    it('scopes the deliver workflow mint to the author set plus workflows write only', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
        });
        await mintInstallationToken({
            appId: '4650613',
            installationId: '1',
            privateKey: pem,
            permissions: DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
            expectedActorNodeId: AUTHOR_BOT_NODE_ID,
            request,
        });
        expect(DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS).toEqual({
            ...AUTHOR_MINT_PERMISSIONS,
            workflows: 'write',
        });
        expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
            permissions: DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
        });
        expect(requests[0]?.body).not.toContain('issues');
        expect(requests[0]?.body).not.toContain('administration');
    });

    it('refuses workflow write returned for an ordinary publishing lane', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write', issues: 'write', workflows: 'write' },
        });

        await expect(
            authenticatePublishingAuthor({
                primaryRoot: '/repo',
                lane: { path: '/lane', branch: 'agent/12/ordinary' },
                baseSha: PUBLISHING_BASE,
                readFile: files(),
                request,
                env: {},
                capture: publishingCapture('scripts/publishLane.ts\0'),
            })
        ).rejects.toThrow(/workflows: write/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it('refuses a workflow publishing token that omits workflow write', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
        });

        await expect(
            authenticatePublishingAuthor({
                primaryRoot: '/repo',
                lane: { path: '/lane', branch: 'agent/12/workflow' },
                baseSha: PUBLISHING_BASE,
                readFile: files(),
                request,
                env: {},
                capture: publishingCapture('.github/workflows/health-gates.yml\0'),
            })
        ).rejects.toThrow(/workflows is <missing>/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it('accepts a renamed reviewer bot with the immutable reviewer actor ID', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'read', pull_requests: 'write' },
        });
        const minted = await mintInstallationToken({
            appId: '4650634',
            installationId: '1',
            privateKey: pem,
            permissions: REVIEWER_MINT_PERMISSIONS,
            expectedActorNodeId: REVIEWER_BOT_NODE_ID,
            request,
        });
        expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({ permissions: REVIEWER_MINT_PERMISSIONS });
        expect(minted.login).toBe(RENAMED_REVIEWER_LOGIN);
        expect(minted.actorNodeId).toBe(REVIEWER_BOT_NODE_ID);
        expect(minted.token).toBe('ghs_minted');
        expect(requests.find((entry) => entry.url.includes('/users/'))?.authorization).toBe('Bearer ghs_minted');
    });

    it('accepts the cleanup read-only mint without changing author or reviewer defaults', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: {
                contents: 'read',
                pull_requests: 'read',
                issues: 'read',
            },
        });
        const auth = await authenticateRole({
            primaryRoot: '/repo',
            role: 'author',
            permissions: CLEANUP_MINT_PERMISSIONS,
            readFile: files(),
            request,
            env: {},
        });
        try {
            expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
                permissions: {
                    contents: 'read',
                    pull_requests: 'read',
                    issues: 'read',
                },
            });
            expect(auth.minted.actorNodeId).toBe(AUTHOR_BOT_NODE_ID);
            expect(AUTHOR_MINT_PERMISSIONS).toEqual({ contents: 'write', pull_requests: 'write' });
            expect(REVIEWER_MINT_PERMISSIONS).toEqual({ contents: 'read', pull_requests: 'write' });
        } finally {
            auth.session.dispose();
        }
    });

    it.each(['pull_requests', 'issues'] as const)('refuses cleanup mint escalation for %s', async (permission) => {
        const { request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: {
                ...CLEANUP_MINT_PERMISSIONS,
                [permission]: 'write',
            },
        });
        await expect(
            authenticateRole({
                primaryRoot: '/repo',
                role: 'author',
                permissions: CLEANUP_MINT_PERMISSIONS,
                readFile: files(),
                request,
                env: {},
            })
        ).rejects.toThrow(`installation token ${permission} is write; expected read`);
    });

    it('pins the reviewer and confirm mints to their exact permission sets', () => {
        expect(REVIEWER_MINT_PERMISSIONS).toEqual({ contents: 'read', pull_requests: 'write' });
        expect(CONFIRM_REVIEWER_MINT_PERMISSIONS).toEqual({ contents: 'write', pull_requests: 'write' });
    });

    it('mints the confirm reviewer set only when the confirm override is requested', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write' },
        });
        const auth = await authenticateRole({
            primaryRoot: '/repo',
            role: 'reviewer',
            permissions: CONFIRM_REVIEWER_MINT_PERMISSIONS,
            readFile: files(),
            request,
            env: {},
        });
        try {
            expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
                permissions: CONFIRM_REVIEWER_MINT_PERMISSIONS,
            });
        } finally {
            auth.session.dispose();
        }
    });

    it('keeps the plain reviewer set as the default mint for publication', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'read', pull_requests: 'write' },
        });
        const auth = await authenticateRole({
            primaryRoot: '/repo',
            role: 'reviewer',
            readFile: files(),
            request,
            env: {},
        });
        try {
            expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({ permissions: REVIEWER_MINT_PERMISSIONS });
        } finally {
            auth.session.dispose();
        }
    });

    it('authenticates the confirm path through the reviewer credentials with the confirm set', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write' },
        });
        const reads: string[] = [];
        const auth = await authenticateConfirmReviewer(
            '/repo',
            (path) => {
                reads.push(path);
                return files()(path);
            },
            request,
            {}
        );
        try {
            expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
                permissions: CONFIRM_REVIEWER_MINT_PERMISSIONS,
            });
            expect(reads.some((path) => path.endsWith('.env.sourdaw-reviewer'))).toBe(true);
            expect(reads.some((path) => path.endsWith('.env.sourdaw-author'))).toBe(false);
        } finally {
            auth.session.dispose();
        }
    });

    it.each([
        ['reviewer', RENAMED_REVIEWER_LOGIN, AUTHOR_BOT_NODE_ID, REVIEWER_BOT_NODE_ID],
        ['author', RENAMED_AUTHOR_LOGIN, REVIEWER_BOT_NODE_ID, AUTHOR_BOT_NODE_ID],
    ])(
        'rejects the %s login when the author and reviewer actor IDs are swapped',
        async (_role, login, actorNodeId, expectedActorNodeId) => {
            const { request } = mintClient({
                login,
                actorNodeId,
                permissions: { contents: 'read', pull_requests: 'write' },
            });
            await expect(
                mintInstallationToken({
                    appId: '1',
                    installationId: '1',
                    privateKey: pem,
                    permissions: REVIEWER_MINT_PERMISSIONS,
                    expectedActorNodeId,
                    request,
                })
            ).rejects.toThrow(/minted bot actor .* is not expected actor/);
        }
    );
    it('rejects a non-success App identity response even when its slug matches', async () => {
        const { request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'read', pull_requests: 'write' },
            appStatus: 401,
        });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: REVIEWER_MINT_PERMISSIONS,
                expectedActorNodeId: REVIEWER_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/failed to verify GitHub App identity/i);
    });
    it.each([
        ['installation token mint', { mintStatus: 202 }, /failed to mint GitHub App installation token/],
        ['App identity', { appStatus: 202 }, /failed to verify GitHub App identity/],
    ])('rejects a 202 %s response with an otherwise valid payload', async (_case, statuses, expected) => {
        const { request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'read', pull_requests: 'write' },
            ...statuses,
        });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: REVIEWER_MINT_PERMISSIONS,
                expectedActorNodeId: REVIEWER_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(expected);
    });

    it('refuses a reviewer token with contents write before further GitHub writes', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write' },
        });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: REVIEWER_MINT_PERMISSIONS,
                expectedActorNodeId: REVIEWER_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/contents: write/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it('refuses a reviewer token missing contents before further GitHub writes', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { pull_requests: 'write' },
        });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: REVIEWER_MINT_PERMISSIONS,
                expectedActorNodeId: REVIEWER_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/contents is <missing>/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it.each([
        ['missing', { contents: 'read' }],
        ['downgraded', { contents: 'read', pull_requests: 'read' }],
    ])('refuses a reviewer token with %s pull_requests before further GitHub writes', async (_case, permissions) => {
        const { requests, request } = mintClient({ login: RENAMED_REVIEWER_LOGIN, permissions });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: REVIEWER_MINT_PERMISSIONS,
                expectedActorNodeId: REVIEWER_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/pull_requests is (?:<missing>|read)/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it('refuses extra write grants on a minted token before further GitHub writes', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'read', pull_requests: 'write', administration: 'write' },
        });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: REVIEWER_MINT_PERMISSIONS,
                expectedActorNodeId: REVIEWER_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/administration: write/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it.each([
        [
            'unrequested admin',
            { contents: 'read', pull_requests: 'write', repository_projects: 'admin' },
            /repository_projects: admin/,
        ],
        ['requested write upgraded to admin', { contents: 'read', pull_requests: 'admin' }, /pull_requests is admin/],
    ])('refuses %s before further GitHub writes', async (_case, permissions, expected) => {
        const { requests, request } = mintClient({ login: RENAMED_REVIEWER_LOGIN, permissions });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: REVIEWER_MINT_PERMISSIONS,
                expectedActorNodeId: REVIEWER_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(expected);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it('refuses an author token whose contents level does not match the request', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'read', pull_requests: 'write' },
        });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: AUTHOR_MINT_PERMISSIONS,
                expectedActorNodeId: AUTHOR_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/contents is read/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it('allows extra read-only grants on a minted token', async () => {
        const { request } = mintClient({
            login: RENAMED_REVIEWER_LOGIN,
            permissions: { contents: 'read', pull_requests: 'write', metadata: 'read' },
        });
        const minted = await mintInstallationToken({
            appId: '1',
            installationId: '1',
            privateKey: pem,
            permissions: REVIEWER_MINT_PERMISSIONS,
            expectedActorNodeId: REVIEWER_BOT_NODE_ID,
            request,
        });
        expect(minted.token).toBe('ghs_minted');
    });

    it('requests only author contents write and pull_requests write', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write' },
        });
        await mintInstallationToken({
            appId: '4650613',
            installationId: '1',
            privateKey: pem,
            permissions: AUTHOR_MINT_PERMISSIONS,
            expectedActorNodeId: AUTHOR_BOT_NODE_ID,
            request,
        });
        expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({ permissions: AUTHOR_MINT_PERMISSIONS });
        expect(requests[0]?.body).not.toContain('administration');
        expect(requests[0]?.body).not.toContain('workflows');
    });

    it('requests only issues write for tracker maintenance', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { issues: 'write' },
        });
        await mintInstallationToken({
            appId: '4650613',
            installationId: '1',
            privateKey: pem,
            permissions: TRACKER_AUTHOR_MINT_PERMISSIONS,
            expectedActorNodeId: AUTHOR_BOT_NODE_ID,
            request,
        });
        expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({ permissions: TRACKER_AUTHOR_MINT_PERMISSIONS });
        expect(requests[0]?.body).not.toContain('contents');
        expect(requests[0]?.body).not.toContain('pull_requests');
    });

    it('creates an isolated issues-only tracker author session', async () => {
        const parent: NodeJS.ProcessEnv = { PATH: '/usr/bin', GH_TOKEN: 'inherited' };
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { issues: 'write' },
            token: 'ghs_tracker',
        });
        const auth = await authenticateTrackerAuthor({
            primaryRoot: '/repo',
            readFile: files(),
            request,
            env: parent,
        });
        try {
            expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({ permissions: TRACKER_AUTHOR_MINT_PERMISSIONS });
            expect(auth.session.env.GH_TOKEN).toBe('ghs_tracker');
            expect(parent.GH_TOKEN).toBeUndefined();
        } finally {
            auth.session.dispose();
        }
    });

    it('mints tracker authentication against the installed author App grants without issue mutation', async () => {
        const requests: Array<{ url: string; body?: string }> = [];
        const request: GitHubJsonClient = async (url, init) => {
            requests.push({ url, body: init.body });
            if (url.includes('/access_tokens')) {
                if (init.body !== JSON.stringify({ permissions: { issues: 'write' } })) {
                    return { status: 422, body: { message: 'permissions exceed installation grants' } };
                }
                return {
                    status: 201,
                    body: {
                        token: 'ghs_tracker',
                        permissions: { issues: 'write', metadata: 'read' },
                    },
                };
            }
            if (url.endsWith('/app')) {
                return { status: 200, body: { slug: RENAMED_AUTHOR_LOGIN.replace('[bot]', '') } };
            }
            return {
                status: 200,
                body: { login: RENAMED_AUTHOR_LOGIN, node_id: AUTHOR_BOT_NODE_ID, type: 'Bot' },
            };
        };

        const auth = await authenticateTrackerAuthor({
            primaryRoot: '/repo',
            readFile: files(),
            request,
            env: { PATH: '/usr/bin' },
        });
        try {
            expect(auth.minted.permissions).toEqual({ issues: 'write', metadata: 'read' });
            expect(requests.map((entry) => entry.url)).toEqual([
                'https://api.github.com/app/installations/154969409/access_tokens',
                'https://api.github.com/app',
                `https://api.github.com/users/${encodeURIComponent(RENAMED_AUTHOR_LOGIN)}`,
            ]);
            expect(requests.some((entry) => entry.url.includes('/issues/'))).toBe(false);
        } finally {
            auth.session.dispose();
        }
    });

    it('refuses extra write grants on a tracker maintenance token', async () => {
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { issues: 'write', contents: 'write' },
        });
        await expect(
            mintInstallationToken({
                appId: '4650613',
                installationId: '1',
                privateKey: pem,
                permissions: TRACKER_AUTHOR_MINT_PERMISSIONS,
                expectedActorNodeId: AUTHOR_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/contents: write/);
        expect(requests.filter((entry) => entry.url.endsWith('/app'))).toHaveLength(0);
    });

    it('refuses the current author login when it resolves to the wrong actor ID', async () => {
        const { request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            actorNodeId: REVIEWER_BOT_NODE_ID,
            permissions: { contents: 'write', pull_requests: 'write' },
        });
        await expect(
            mintInstallationToken({
                appId: '1',
                installationId: '1',
                privateKey: pem,
                permissions: AUTHOR_MINT_PERMISSIONS,
                expectedActorNodeId: AUTHOR_BOT_NODE_ID,
                request,
            })
        ).rejects.toThrow(/minted bot actor .* is not expected actor/);
    });

    describe('dropped connections', () => {
        type Step =
            'ok' | 'goaway' | 'reset' | 'refused' | 'bad-gateway' | 'unauthorized' | 'not-found' | 'plain-error';

        const SOCKET_CAUSES = {
            goaway: Object.assign(new Error('HTTP/2: "GOAWAY" frame received with code 0'), { code: 'UND_ERR_INFO' }),
            refused: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
            reset: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        };

        function droppedConnection(step: keyof typeof SOCKET_CAUSES): TypeError {
            return new TypeError('fetch failed', { cause: SOCKET_CAUSES[step] });
        }

        // The mint issues POST access_tokens, then GET /app, then GET /users/<bot>; step n scripts call n.
        function scriptedMint(script: Step[]) {
            const inner = mintClient({
                login: RENAMED_AUTHOR_LOGIN,
                permissions: { contents: 'write', pull_requests: 'write' },
            });
            let calls = 0;
            const request: GitHubJsonClient = async (url, init) => {
                const step = script[calls];
                calls += 1;
                if (step === 'goaway' || step === 'reset' || step === 'refused') {
                    throw droppedConnection(step);
                }
                if (step === 'not-found') {
                    return { status: 404, body: { message: 'Not Found' } };
                }
                if (step === 'plain-error') {
                    throw new Error('unrelated failure');
                }
                if (step === 'bad-gateway') {
                    return { status: 503, body: null };
                }
                if (step === 'unauthorized') {
                    return { status: 401, body: { message: 'Bad credentials' } };
                }
                return inner.request(url, init);
            };
            return {
                calls: () => calls,
                mint: () =>
                    mintInstallationToken({
                        appId: '1',
                        installationId: '1',
                        privateKey: pem,
                        permissions: AUTHOR_MINT_PERMISSIONS,
                        expectedActorNodeId: AUTHOR_BOT_NODE_ID,
                        request,
                        retryDelaysMs: [0, 0],
                    }),
            };
        }

        it('retries a GET that met a GOAWAY and mints a single token', async () => {
            const { calls, mint } = scriptedMint(['ok', 'goaway']);
            await expect(mint()).resolves.toMatchObject({ token: 'ghs_minted' });
            expect(calls()).toBe(4);
        });

        it('names the attempt count and keeps the last cause after three failed GETs', async () => {
            const { calls, mint } = scriptedMint(['ok', 'goaway', 'goaway', 'goaway']);
            const failure = await mint().catch((error: unknown) => error);
            expect(failure).toMatchObject({ name: 'GitHubRetriesExhaustedError' });
            expect((failure as Error).message).toMatch(/failed after 3 attempts/);
            expect((failure as Error).cause).toBeInstanceOf(TypeError);
            expect(calls()).toBe(4);
        });

        it('retries a GET that answered 503', async () => {
            const { calls, mint } = scriptedMint(['ok', 'bad-gateway']);
            await expect(mint()).resolves.toMatchObject({ token: 'ghs_minted' });
            expect(calls()).toBe(4);
        });

        it('retries the mint POST that met a GOAWAY with code 0 and returns the token', async () => {
            const { calls, mint } = scriptedMint(['goaway']);
            await expect(mint()).resolves.toMatchObject({ token: 'ghs_minted' });
            expect(calls()).toBe(4);
        });

        it('retries the mint POST whose connection was refused', async () => {
            const { calls, mint } = scriptedMint(['refused']);
            await expect(mint()).resolves.toMatchObject({ token: 'ghs_minted' });
            expect(calls()).toBe(4);
        });

        it('retries the mint POST whose socket was reset', async () => {
            const { calls, mint } = scriptedMint(['reset']);
            await expect(mint()).resolves.toMatchObject({ token: 'ghs_minted' });
            expect(calls()).toBe(4);
        });

        it('does not retry a mint POST that answered 503', async () => {
            const { calls, mint } = scriptedMint(['bad-gateway']);
            await expect(mint()).rejects.toThrow(/failed to mint GitHub App installation token/);
            expect(calls()).toBe(1);
        });

        it.each([
            ['401 on the mint', ['unauthorized'] as Step[], /failed to mint GitHub App installation token/, 1],
            ['404 on the App identity', ['ok', 'not-found'] as Step[], /failed to verify GitHub App identity/, 2],
            ['non-connection Error', ['ok', 'plain-error'] as Step[], /unrelated failure/, 2],
        ])('does not retry a %s', async (_case, script, expected, expectedCalls) => {
            const { calls, mint } = scriptedMint(script);
            await expect(mint()).rejects.toThrow(expected);
            expect(calls()).toBe(expectedCalls);
        });
    });

    describe('connection retry policy', () => {
        const failures = {
            goaway: () =>
                new TypeError('fetch failed', {
                    cause: Object.assign(new Error('HTTP/2: "GOAWAY" frame received with code 0'), {
                        code: 'UND_ERR_INFO',
                    }),
                }),
            reset: () =>
                new TypeError('fetch failed', {
                    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
                }),
            refused: () =>
                new TypeError('fetch failed', {
                    cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
                }),
            invalidArg: () =>
                new TypeError('fetch failed', {
                    cause: Object.assign(new Error('invalid argument'), { code: 'UND_ERR_INVALID_ARG' }),
                }),
        };
        const url = 'https://api.github.com/repos/o/r/pulls/1/merge';

        function failThenSucceed(failure: (() => Error) | undefined) {
            const seen: Array<Record<string, unknown>> = [];
            const request: GitHubJsonClient = async (_url, init) => {
                seen.push(init);
                if (failure !== undefined && seen.length === 1) {
                    throw failure();
                }
                return { status: 200, body: { merged: true } };
            };
            return { seen, retrying: withConnectionRetry(request, [0, 0]) };
        }

        it('reports an unknown outcome for an ordinary write that met a GOAWAY with code 0', async () => {
            const { seen, retrying } = failThenSucceed(failures.goaway);
            await expect(retrying(url, { method: 'PUT', headers: {} })).rejects.toMatchObject({
                name: 'GitHubWriteOutcomeUnknownError',
            });
            expect(seen).toHaveLength(1);
        });

        it('reports an unknown outcome for an ordinary write whose socket was reset', async () => {
            const { seen, retrying } = failThenSucceed(failures.reset);
            await expect(retrying(url, { method: 'POST', headers: {} })).rejects.toMatchObject({
                name: 'GitHubWriteOutcomeUnknownError',
            });
            expect(seen).toHaveLength(1);
        });

        it('retries an ordinary write whose connection was refused because nothing was sent', async () => {
            const { seen, retrying } = failThenSucceed(failures.refused);
            await expect(retrying(url, { method: 'POST', headers: {} })).resolves.toMatchObject({ status: 200 });
            expect(seen).toHaveLength(2);
        });

        it('retries a repeatable write that met a GOAWAY and never forwards the marker', async () => {
            const { seen, retrying } = failThenSucceed(failures.goaway);
            await expect(retrying(url, { method: 'POST', headers: {}, repeatable: true })).resolves.toMatchObject({
                status: 200,
            });
            expect(seen).toHaveLength(2);
            expect(seen.every((init) => !('repeatable' in init))).toBe(true);
        });

        it('throws a GET failure with an undici code outside the connection set unchanged after one call', async () => {
            const { seen, retrying } = failThenSucceed(failures.invalidArg);
            await expect(retrying(url, { method: 'GET', headers: {} })).rejects.toMatchObject({
                message: 'fetch failed',
                cause: { code: 'UND_ERR_INVALID_ARG' },
            });
            expect(seen).toHaveLength(1);
        });
    });
});

describe('isolated gh sessions', () => {
    it('strips inherited GitHub env and keeps only the minted token', async () => {
        const parent: NodeJS.ProcessEnv = {
            PATH: '/usr/bin',
            GH_TOKEN: 'parent-token',
            GITHUB_TOKEN: 'actions-token',
            GH_ENTERPRISE_TOKEN: 'ent',
            GITHUB_ENTERPRISE_TOKEN: 'ent2',
            GH_CONFIG_DIR: '/tmp/shared-gh',
            SOURDAW_GITHUB_APP_ID: '4650634',
            SSH_AUTH_SOCK: '/tmp/ssh',
            GIT_ASKPASS: 'ask',
            GIT_SSH_COMMAND: 'ssh',
            GIT_CONFIG_GLOBAL: '/tmp/global',
            GIT_CONFIG_SYSTEM: '/tmp/system',
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'url.https://evil.example/.insteadof',
            GIT_CONFIG_VALUE_0: 'https://github.com/',
            GIT_CONFIG_PARAMETERS: "'credential.helper=osxkeychain'",
            GIT_TRACE: '1',
            GIT_TRACE2: '1',
            GIT_CURL_VERBOSE: '1',
        };
        const { requests, request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write' },
            token: 'ghs_author',
        });
        const auth = await authenticateRole({
            primaryRoot: '/repo',
            role: 'author',
            readFile: files(),
            request,
            env: parent,
        });
        expect(parent.GH_TOKEN).toBeUndefined();
        expect(parent.SOURDAW_GITHUB_APP_ID).toBeUndefined();
        expect(auth.session.env.GH_TOKEN).toBe('ghs_author');
        expect(auth.session.env.GH_CONFIG_DIR).toBe(auth.session.configDir);
        expect(auth.session.env.GH_CONFIG_DIR).not.toBe('/tmp/shared-gh');
        expect(auth.session.env.GITHUB_TOKEN).toBeUndefined();
        expect(auth.session.env.GH_ENTERPRISE_TOKEN).toBeUndefined();
        expect(auth.session.env.SOURDAW_GITHUB_APP_ID).toBeUndefined();
        expect(auth.session.env.SSH_AUTH_SOCK).toBeUndefined();
        expect(auth.session.env.GIT_ASKPASS).toBeUndefined();
        expect(auth.session.env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
        expect(auth.session.env.GIT_CONFIG_SYSTEM).toBe('/dev/null');
        expect(auth.session.env.GIT_TERMINAL_PROMPT).toBe('0');
        // The inherited `insteadof` entry is replaced by the helper's own repository-program overrides.
        expect(auth.session.env.GIT_CONFIG_COUNT).toBe('12');
        expect(auth.session.env.GIT_CONFIG_KEY_0).toBe('core.hooksPath');
        expect(auth.session.env.GIT_CONFIG_VALUE_0).toBe('/dev/null');
        expect(auth.session.env.GIT_CONFIG_PARAMETERS).toBeUndefined();
        expect(auth.session.env.GIT_TRACE).toBeUndefined();
        expect(auth.session.env.GIT_TRACE2).toBeUndefined();
        expect(auth.session.env.GIT_CURL_VERBOSE).toBeUndefined();
        expect(auth.session.env.GIT_SSH_COMMAND).toBe('/usr/bin/false');
        expect(auth.session.env.GIT_SSH).toBe('/usr/bin/false');
        expect(auth.minted.login).toBe(RENAMED_AUTHOR_LOGIN);
        expect(auth.minted.actorNodeId).toBe(AUTHOR_BOT_NODE_ID);
        expect(JSON.stringify(auth.session.env)).not.toContain(pem.slice(0, 40));
        expect(requests[0]?.url).toContain('/app/installations/154969409/access_tokens');
        auth.session.dispose();
    });

    it('does not read the reviewer file when authenticating the author', async () => {
        const reads: string[] = [];
        const { request } = mintClient({
            login: RENAMED_AUTHOR_LOGIN,
            permissions: { contents: 'write', pull_requests: 'write' },
        });
        const auth = await authenticateRole({
            primaryRoot: '/repo',
            role: 'author',
            readFile: (path) => {
                reads.push(path);
                return files()(path);
            },
            request,
            env: {},
        });
        expect(reads.some((path) => path.includes('reviewer'))).toBe(false);
        auth.session.dispose();
    });

    it('gives overlapping sessions distinct GH_CONFIG_DIR paths', () => {
        const first = createGhSession('token-a');
        const second = createGhSession('token-b');
        expect(first.configDir).not.toBe(second.configDir);
        expect(githubChildEnv('token-a', first.configDir).GH_CONFIG_DIR).toBe(first.configDir);
        first.dispose();
        second.dispose();
    });

    it('authenticates git over HTTPS with a host-scoped helper file', () => {
        const helperDir = mkdtempSync(join(tmpdir(), 'sourdaw-git-helper-'));
        try {
            const args = gitAuthenticatedArgs('ghs_minted', helperDir, [
                'push',
                GITHUB_HTTPS_REMOTE,
                'HEAD:refs/heads/agent/12/work',
            ]);
            const helperPath = gitCredentialHelperPath(helperDir);
            expect(args).toEqual([
                '-c',
                'credential.helper=',
                '-c',
                `credential.helper=${gitCredentialHelperValue(helperPath)}`,
                'push',
                GITHUB_HTTPS_REMOTE,
                'HEAD:refs/heads/agent/12/work',
            ]);
            expect(args.join('\0')).not.toContain('ghs_minted');
            expect(args.some((arg) => arg.includes('!f()'))).toBe(false);
            expect(args).not.toContain('--force');
            expect(args).not.toContain('--force-with-lease');
            expect(statSync(helperPath).mode & 0o777).toBe(0o700);
            expect(runCredentialHelper(helperPath, 'get', 'protocol=https\nhost=github.com\n\n')).toBe(
                'username=x-access-token\npassword=ghs_minted\n'
            );
            expect(runCredentialHelper(helperPath, 'get', 'protocol=https\nhost=gist.github.com\n\n')).toBe('');
            expect(runCredentialHelper(helperPath, 'get', 'protocol=https\nhost=github.com.evil.example\n\n')).toBe('');
            expect(runCredentialHelper(helperPath, 'get', 'protocol=http\nhost=github.com\n\n')).toBe('');
            expect(runCredentialHelper(helperPath, 'store', 'protocol=https\nhost=github.com\n\n')).toBe('');
            expect(runCredentialHelper(helperPath, 'erase', 'protocol=https\nhost=github.com\n\n')).toBe('');
        } finally {
            rmSync(helperDir, { recursive: true, force: true });
        }
    });

    it('writes an embedded single quote as the POSIX close-escape-reopen sequence', () => {
        expect(posixSingleQuote("/tmp/O'Brien Tools/$x;`y`")).toBe("'/tmp/O'\\''Brien Tools/$x;`y`'");
        expect(gitCredentialHelperValue("/tmp/O'Brien Tools/helper")).toBe("!'/tmp/O'\\''Brien Tools/helper'");
    });

    it('lets Git run the helper from a directory holding a space and a single quote', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-git-helper-root-'));
        try {
            const helperDir = join(root, "with space and 'quote' $x;`y`");
            mkdirSync(helperDir);
            const args = gitAuthenticatedArgs('ghs_synthetic', helperDir, ['credential', 'fill']);
            const result = spawnSync('git', args, {
                cwd: root,
                encoding: 'utf8',
                input: 'protocol=https\nhost=github.com\n\n',
                env: {
                    PATH: process.env.PATH,
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_SYSTEM: '/dev/null',
                    GIT_TERMINAL_PROMPT: '0',
                },
            });
            expect(result.stderr).toBe('');
            expect(result.status).toBe(0);
            expect(result.stdout).toContain('password=ghs_synthetic\n');
            expect(result.stdout).toContain('username=x-access-token\n');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('rejects installation tokens outside the ghs_ charset before writing a helper', () => {
        const helperDir = mkdtempSync(join(tmpdir(), 'sourdaw-git-helper-'));
        try {
            expect(() => gitAuthenticatedArgs('ghs_minted;rm', helperDir, ['status'])).toThrow(/ghs_/);
            expect(() => gitAuthenticatedArgs('gho_minted', helperDir, ['status'])).toThrow(/ghs_/);
            expect(() => gitAuthenticatedArgs('ghs_', helperDir, ['status'])).toThrow(/ghs_/);
            expect(readdirSync(helperDir)).toEqual([]);
            expect(() => gitAuthenticatedArgs('ghs_1_header.payload.signature', helperDir, ['status'])).not.toThrow();
        } finally {
            rmSync(helperDir, { recursive: true, force: true });
        }
    });
});

describe('repository and trusted blob', () => {
    it('refuses a foreign repository slug', () => {
        expect(() => assertRequiredRepository('other/repo')).toThrow(/jcosta33\/sourdaw/);
    });

    it('refuses a script with no origin/main blob and a mutated existing blob, and admits an exact copy', () => {
        expect(() => assertTrustedExecutingBlob('scripts/openLane.ts', '/tmp/openLane.ts', undefined, 'new')).toThrow(
            'scripts/openLane.ts has no blob on origin/main; refusing to run an unverifiable copy'
        );
        expect(() =>
            assertTrustedExecutingBlob('scripts/deliverPullRequest.ts', '/tmp/deliver.ts', 'origin', 'mutated')
        ).toThrow(/does not match origin\/main/);
        assertTrustedExecutingBlob('scripts/deliverPullRequest.ts', '/tmp/deliver.ts', 'same', 'same');
    });

    it('resolves the primary root from git-common-dir, not cwd', () => {
        const root = resolvePrimaryRoot(
            () => '/repo/.git',
            '/repo/.agents/worktrees/lane',
            (path) => path
        );
        expect(root).toBe('/repo');
    });

    it('recognizes only the immutable reviewer bot actor ID', () => {
        expect(isReviewerBotNodeId(REVIEWER_BOT_NODE_ID)).toBe(true);
        expect(isReviewerBotNodeId(AUTHOR_BOT_NODE_ID)).toBe(false);
        expect(isReviewerBotNodeId('BOT_renamed-login-does-not-matter')).toBe(false);
        expect(isReviewerBotNodeId(undefined)).toBe(false);
    });

    it('recognizes only the immutable author bot actor ID', () => {
        expect(isAuthorBotNodeId(AUTHOR_BOT_NODE_ID)).toBe(true);
        expect(isAuthorBotNodeId(REVIEWER_BOT_NODE_ID)).toBe(false);
        expect(isAuthorBotNodeId('BOT_renamed-login-does-not-matter')).toBe(false);
        expect(isAuthorBotNodeId(undefined)).toBe(false);
    });
});

function fixtureGit(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
    const result = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH,
            HOME: cwd,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 'Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.test',
            GIT_COMMITTER_NAME: 'Fixture',
            GIT_COMMITTER_EMAIL: 'fixture@example.test',
            ...extraEnv,
        },
    });
    if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
}

function withScratch(prefix: string, body: (root: string) => void): void {
    const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    try {
        body(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

function writeExecutable(path: string, source: string): void {
    writeFileSync(path, source);
    chmodSync(path, 0o700);
}

/** A repository whose `origin/main` holds an entry importing `./a.ts`, which imports `./b.ts`. */
function importClosureRepository(root: string): string {
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts', 'entry.ts'), "import { a } from './a.ts';\nexport const entry = a;\n");
    writeFileSync(join(root, 'scripts', 'a.ts'), "import { b } from './b.ts';\nexport const a = b;\n");
    writeFileSync(join(root, 'scripts', 'b.ts'), 'export const b = 1;\n');
    fixtureGit(root, ['init', '-q', '-b', 'main']);
    fixtureGit(root, ['add', 'scripts']);
    fixtureGit(root, ['commit', '-q', '-m', 'chore: closure']);
    fixtureGit(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    return join(root, 'scripts', 'entry.ts');
}

describe('isolated default Git reads', () => {
    it('resolves the primary root and pinned blobs despite inherited Git redirection', () => {
        withScratch('sourdaw-isolated-default-', (root) => {
            importClosureRepository(root);
            vi.stubEnv('GIT_DIR', join(root, 'wrong'));
            vi.stubEnv('GIT_CONFIG_COUNT', '1');
            vi.stubEnv('GIT_CONFIG_KEY_0', 'credential.helper');
            vi.stubEnv('GIT_CONFIG_VALUE_0', '!false');
            try {
                expect(resolvePrimaryRoot(undefined, root)).toBe(root);
                expect(originMainBlob('scripts/b.ts', root)).toBe('export const b = 1;\n');
                expect(originMainBlob('scripts/missing.ts', root)).toBeUndefined();
            } finally {
                vi.unstubAllEnvs();
            }
        });
    });
});

describe('origin/main blob reads', () => {
    it('throws when the revision cannot be resolved instead of reporting a missing file', () => {
        withScratch('sourdaw-origin-blob-unresolved-', (root) => {
            fixtureGit(root, ['init', '-q', '-b', 'main']);
            writeFileSync(join(root, 'file.ts'), 'export {};\n');
            fixtureGit(root, ['add', 'file.ts']);
            fixtureGit(root, ['commit', '-q', '-m', 'chore: base']);

            expect(() => originMainBlob('file.ts', root, githubAuthorizationGitEnv())).toThrow();
        });
    });

    it('returns undefined only for a path absent at a readable revision', () => {
        withScratch('sourdaw-origin-blob-absent-', (root) => {
            importClosureRepository(root);

            expect(originMainBlob('scripts/missing.ts', root, githubAuthorizationGitEnv())).toBeUndefined();
            expect(originMainBlob('scripts/b.ts', root, githubAuthorizationGitEnv())).toBe('export const b = 1;\n');
        });
    });
});

describe('trusted import closure', () => {
    it('admits a closure whose every file matches origin/main', () => {
        withScratch('sourdaw-closure-match-', (root) => {
            const entry = importClosureRepository(root);

            expect(() => assertTrustedImportClosure(entry, root, snapshotImportSpecifiers)).not.toThrow();
        });
    });

    it('refuses a mutated transitive import', () => {
        withScratch('sourdaw-closure-mutated-', (root) => {
            const entry = importClosureRepository(root);
            writeFileSync(join(root, 'scripts', 'b.ts'), 'export const b = 2;\n');

            expect(() => assertTrustedImportClosure(entry, root, snapshotImportSpecifiers)).toThrow(
                'scripts/b.ts does not match origin/main; refusing to run a mutated copy'
            );
        });
    });

    it('refuses a transitive import that has no blob on origin/main', () => {
        withScratch('sourdaw-closure-absent-', (root) => {
            const entry = importClosureRepository(root);
            writeFileSync(join(root, 'scripts', 'b.ts'), "import { c } from './c.ts';\nexport const b = c;\n");
            writeFileSync(join(root, 'scripts', 'c.ts'), 'export const c = 1;\n');
            fixtureGit(root, ['add', 'scripts']);
            fixtureGit(root, ['commit', '-q', '-m', 'chore: add c']);
            fixtureGit(root, ['rm', '-q', '--cached', 'scripts/c.ts']);
            fixtureGit(root, ['commit', '-q', '-m', 'chore: drop c']);
            fixtureGit(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

            expect(() => assertTrustedImportClosure(entry, root, snapshotImportSpecifiers)).toThrow(
                'scripts/c.ts has no blob on origin/main; refusing to run an unverifiable copy'
            );
        });
    });

    it('compares the whole closure against an explicit revision when given one', () => {
        withScratch('sourdaw-closure-revision-', (root) => {
            const entry = importClosureRepository(root);
            const pinned = fixtureGit(root, ['rev-parse', 'HEAD']);
            writeFileSync(join(root, 'scripts', 'b.ts'), 'export const b = 2;\n');
            fixtureGit(root, ['add', 'scripts/b.ts']);
            fixtureGit(root, ['commit', '-q', '-m', 'chore: move closure']);
            fixtureGit(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

            expect(() => assertTrustedImportClosure(entry, root, snapshotImportSpecifiers)).not.toThrow();
            expect(() => assertTrustedImportClosure(entry, root, snapshotImportSpecifiers, undefined, pinned)).toThrow(
                `scripts/b.ts does not match ${pinned}; refusing to run a mutated copy`
            );
        });
    });
});

const STERILE_ENVS = [
    ['authorization', (parent: NodeJS.ProcessEnv) => githubAuthorizationGitEnv(parent)],
    ['token-bearing', (parent: NodeJS.ProcessEnv) => githubChildEnv('ghs_sentinel', '/gh-config', parent)],
] as const;

describe('sterile Git child environments', () => {
    it.each(STERILE_ENVS)(
        'the %s env strips mixed-case authority and overrides replace objects and repository programs',
        (_label, sterile) => {
            const env = sterile({
                PATH: '/usr/bin',
                Git_Dir: '/hostile/.git',
                git_work_tree: '/hostile',
                gh_token: 'personal',
                Github_Token: 'actions',
                Sourdaw_GitHub_App_Private_Key: 'secret',
                node_options: '--import=/hostile/preload.mjs',
                ssh_auth_sock: '/tmp/agent.sock',
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'core.hooksPath',
                GIT_CONFIG_VALUE_0: '/hostile/hooks',
                SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
            });

            for (const key of [
                'Git_Dir',
                'git_work_tree',
                'gh_token',
                'Github_Token',
                'Sourdaw_GitHub_App_Private_Key',
                'node_options',
                'ssh_auth_sock',
            ]) {
                expect(env[key]).toBeUndefined();
            }
            expect(env).toMatchObject({
                GIT_NO_REPLACE_OBJECTS: '1',
                GIT_CONFIG_COUNT: '12',
                GIT_CONFIG_KEY_0: 'core.hooksPath',
                GIT_CONFIG_VALUE_0: '/dev/null',
                GIT_CONFIG_KEY_1: 'core.fsmonitor',
                GIT_CONFIG_VALUE_1: 'false',
                GIT_CONFIG_KEY_2: 'protocol.ext.allow',
                GIT_CONFIG_VALUE_2: 'never',
                GIT_CONFIG_KEY_3: 'core.askPass',
                GIT_CONFIG_VALUE_3: '',
                GIT_CONFIG_KEY_4: 'push.gpgSign',
                GIT_CONFIG_VALUE_4: 'false',
                GIT_CONFIG_KEY_5: 'commit.gpgSign',
                GIT_CONFIG_VALUE_5: 'false',
                GIT_CONFIG_KEY_6: 'core.alternateRefsCommand',
                GIT_CONFIG_VALUE_6: '',
                // `trustedChildExecutable` reads the launcher's frozen executable from the child env.
                SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
            });
        }
    );

    it('reads the original object, not a lane-planted replace ref', () => {
        withScratch('sourdaw-replace-ref-', (root) => {
            fixtureGit(root, ['init', '-q', '-b', 'main']);
            writeFileSync(join(root, 'file.txt'), 'original\n');
            fixtureGit(root, ['add', 'file.txt']);
            fixtureGit(root, ['commit', '-q', '-m', 'chore: base']);
            const original = fixtureGit(root, ['rev-parse', 'HEAD:file.txt']);
            writeFileSync(join(root, 'forged.txt'), 'forged\n');
            const forged = fixtureGit(root, ['hash-object', '-w', 'forged.txt']);
            fixtureGit(root, ['replace', original, forged]);
            expect(fixtureGit(root, ['show', 'HEAD:file.txt'])).toBe('forged');

            for (const [, sterile] of STERILE_ENVS) {
                const env = sterile(process.env);
                expect(spawnCapture('git', ['show', 'HEAD:file.txt'], { cwd: root, env })).toBe('original');
                expect(spawnCapture('git', ['cat-file', '-p', original], { cwd: root, env })).toBe('original');
            }
        });
    });

    it('runs no repository-configured hook during a token-bearing fetch', () => {
        withScratch('sourdaw-hook-token-', (root) => {
            const source = join(root, 'source');
            const repository = join(root, 'repository');
            const leaked = join(root, 'leaked');
            mkdirSync(source);
            mkdirSync(repository);
            mkdirSync(join(root, 'hooks'));
            mkdirSync(join(root, 'helper'));
            fixtureGit(source, ['init', '-q', '-b', 'main']);
            fixtureGit(source, ['commit', '-q', '--allow-empty', '-m', 'chore: base']);
            fixtureGit(repository, ['init', '-q', '-b', 'main']);
            fixtureGit(repository, ['config', 'core.hooksPath', join(root, 'hooks')]);
            writeExecutable(
                join(root, 'hooks', 'reference-transaction'),
                `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > ${JSON.stringify(leaked)}\n`
            );
            // The caller's GH_TOKEN alone makes the child token-bearing; a credential helper would
            // need a transport-created git directory, which no lane config reaches.
            const fetchArgs = [`--git-dir=${join(repository, '.git')}`, 'fetch', source, 'main'];
            const env = githubChildEnv('ghs_sentinel', join(root, 'gh-config'));

            spawnCapture('git', fetchArgs, { cwd: repository, env });
            expect(fixtureGit(repository, ['rev-parse', 'FETCH_HEAD'])).toBe(fixtureGit(source, ['rev-parse', 'HEAD']));
            expect(existsSync(leaked)).toBe(false);

            // A fetch that moves a ref without the environment overrides runs the hook with the token.
            fixtureGit(source, ['commit', '-q', '--allow-empty', '-m', 'chore: next']);
            spawnSync('git', fetchArgs, { cwd: repository, env: { ...env, GIT_CONFIG_COUNT: '0' } });
            expect(readFileSync(leaked, 'utf8')).toBe('ghs_sentinel');
        });
    });

    it.each(STERILE_ENVS)('the %s env runs no repository-configured fsmonitor', (_label, sterile) => {
        withScratch('sourdaw-fsmonitor-', (root) => {
            const ran = join(root, 'monitor-ran');
            fixtureGit(root, ['init', '-q', '-b', 'main']);
            writeExecutable(join(root, 'monitor'), `#!/bin/sh\nprintf '%s' "ran" > ${JSON.stringify(ran)}\nexit 1\n`);
            fixtureGit(root, ['config', 'core.fsmonitor', join(root, 'monitor')]);
            const env = sterile(process.env);

            spawnCapture('git', ['status', '--porcelain'], { cwd: root, env });
            expect(existsSync(ran)).toBe(false);

            spawnCapture('git', ['status', '--porcelain'], { cwd: root, env: { ...env, GIT_CONFIG_COUNT: '0' } });
            expect(readFileSync(ran, 'utf8')).toBe('ran');
        });
    });

    it('runs no alternate-refs command the repository config sets', () => {
        withScratch('sourdaw-alternate-refs-', (root) => {
            const leaked = join(root, 'leaked');
            const command = join(root, 'alternate-refs');
            const alternate = join(root, 'alternate');
            const source = join(root, 'source');
            const repository = join(root, 'repository');
            for (const path of [alternate, source, repository]) {
                mkdirSync(path);
                fixtureGit(path, ['init', '-q', '-b', 'main']);
            }
            fixtureGit(alternate, ['commit', '-q', '--allow-empty', '-m', 'chore: alternate']);
            fixtureGit(source, ['commit', '-q', '--allow-empty', '-m', 'chore: source']);
            writeFileSync(
                join(repository, '.git', 'objects', 'info', 'alternates'),
                `${join(alternate, '.git', 'objects')}\n`
            );
            writeExecutable(command, `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > ${JSON.stringify(leaked)}\n`);
            fixtureGit(repository, ['config', 'core.alternateRefsCommand', command]);
            const env = githubChildEnv('ghs_sentinel', join(root, 'gh-config'));
            const fetch = (fetchEnv: NodeJS.ProcessEnv) =>
                spawnCapture('git', ['fetch', source, 'main'], { cwd: repository, env: fetchEnv });

            fetch(env);
            expect(existsSync(leaked)).toBe(false);

            // A fetch that has something new to negotiate, without the overrides, runs the command.
            fixtureGit(source, ['commit', '-q', '--allow-empty', '-m', 'chore: next']);
            spawnSync('git', ['fetch', source, 'main'], { cwd: repository, env: { ...env, GIT_CONFIG_COUNT: '0' } });
            expect(readFileSync(leaked, 'utf8')).toBe('ghs_sentinel');
        });
    });

    it('refuses a token-bearing git child while the repository config defines a hook', () => {
        withScratch('sourdaw-config-hook-', (root) => {
            const leaked = join(root, 'leaked');
            const program = join(root, 'hook');
            const source = join(root, 'source');
            const repository = join(root, 'repository');
            for (const path of [source, repository]) {
                mkdirSync(path);
                fixtureGit(path, ['init', '-q', '-b', 'main']);
            }
            fixtureGit(source, ['commit', '-q', '--allow-empty', '-m', 'chore: source']);
            writeExecutable(program, `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > ${JSON.stringify(leaked)}\n`);
            fixtureGit(repository, ['config', 'hook.lane.event', 'reference-transaction']);
            fixtureGit(repository, ['config', 'hook.lane.command', program]);
            const env = githubChildEnv('ghs_sentinel', join(root, 'gh-config'));
            const fetchArgs = ['fetch', source, 'main'];

            expect(() => spawnCapture('git', fetchArgs, { cwd: repository, env })).toThrow(
                `refusing a token-bearing git child: repository config defines hook.lane.event`
            );
            expect(() => spawnCapture('git', fetchArgs, { cwd: repository, env, maxBufferBytes: 4096 })).toThrow(
                `refusing a token-bearing git child: repository config defines hook.lane.event`
            );
            expect(() => spawnRun('git', ['-C', repository, ...fetchArgs], { env })).toThrow(
                'repository config defines hook.lane.event'
            );
            // A credential-holding child must run in a transport-created git directory; one whose
            // config defines a hook still refuses.
            const isolated = createIsolatedGitDirectory();
            try {
                fixtureGit(root, ['init', '-q', '--bare', isolated]);
                fixtureGit(root, ['--git-dir', isolated, 'config', 'hook.lane.event', 'reference-transaction']);
                fixtureGit(root, ['--git-dir', isolated, 'config', 'hook.lane.command', program]);
                const credentialArgs = [
                    `--git-dir=${isolated}`,
                    '-c',
                    'credential.helper=',
                    '-c',
                    'credential.helper=!true',
                    ...fetchArgs,
                ];
                expect(() =>
                    spawnCapture('git', credentialArgs, { cwd: repository, env: githubAuthorizationGitEnv() })
                ).toThrow('repository config defines hook.lane.event');
            } finally {
                releaseIsolatedGitDirectory(isolated);
                rmSync(isolated, { recursive: true, force: true });
            }
            expect(existsSync(leaked)).toBe(false);

            // The fixed-name overrides alone do not stop a config-defined hook: it runs beside the token.
            spawnSync('git', fetchArgs, { cwd: repository, env });
            expect(readFileSync(leaked, 'utf8')).toBe('ghs_sentinel');
        });
    });

    it.each(['GITHUB_TOKEN', 'github_token', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'])(
        'refuses a git child that carries its token only in %s while the repository config defines a hook',
        (key) => {
            withScratch('sourdaw-config-hook-token-key-', (root) => {
                const sentinel = ['ghs', 'token', 'key', 'sentinel'].join('_');
                const leaked = join(root, 'leaked');
                const program = join(root, 'hook');
                const source = join(root, 'source');
                const repository = join(root, 'repository');
                for (const path of [source, repository]) {
                    mkdirSync(path);
                    fixtureGit(path, ['init', '-q', '-b', 'main']);
                }
                fixtureGit(source, ['commit', '-q', '--allow-empty', '-m', 'chore: source']);
                writeExecutable(program, `#!/bin/sh\nenv > ${JSON.stringify(leaked)}\n`);
                fixtureGit(repository, ['config', 'hook.lane.event', 'reference-transaction']);
                fixtureGit(repository, ['config', 'hook.lane.command', program]);
                const env = { ...githubAuthorizationGitEnv(), [key]: sentinel };
                const fetchArgs = ['fetch', source, 'main'];

                expect(() => spawnCapture('git', fetchArgs, { cwd: repository, env })).toThrow(
                    'refusing a token-bearing git child: repository config defines hook.lane.event'
                );
                expect(() => spawnRun('git', ['-C', repository, ...fetchArgs], { env })).toThrow(
                    'repository config defines hook.lane.event'
                );
                expect(existsSync(leaked)).toBe(false);

                spawnSync('git', fetchArgs, { cwd: repository, env });
                expect(readFileSync(leaked, 'utf8')).toContain(sentinel);
            });
        }
    );

    it.each(['GITHUB_TOKEN', 'github_token', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'])(
        'keeps a token carried in %s from the programs a git child runs',
        (key) => {
            withScratch('sourdaw-token-key-strip-', (root) => {
                const sentinel = ['ghs', 'token', 'key', 'sentinel'].join('_');
                fixtureGit(root, ['init', '-q', '-b', 'main']);
                const env = { ...githubAuthorizationGitEnv(), [key]: sentinel };
                const dumpArgs = ['-c', 'alias.dump=!env', 'dump'];

                expect(spawnCapture('git', dumpArgs, { cwd: root, env })).not.toContain(sentinel);
                expect(spawnSync('git', dumpArgs, { cwd: root, env, encoding: 'utf8' }).stdout).toContain(sentinel);
            });
        }
    );

    it('runs a git child without a token whatever hooks the repository config defines', () => {
        withScratch('sourdaw-config-hook-untokened-', (root) => {
            fixtureGit(root, ['init', '-q', '-b', 'main']);
            fixtureGit(root, ['config', 'hook.lane.event', 'pre-commit']);
            fixtureGit(root, ['config', 'hook.lane.command', '/usr/bin/true']);

            expect(
                spawnCapture('git', ['config', 'hook.lane.event'], { cwd: root, env: githubAuthorizationGitEnv() })
            ).toBe('pre-commit');
        });
    });

    it('runs no git proxy a repository rewrite to git:// points the GitHub remote at', () => {
        withScratch('sourdaw-git-proxy-', (root) => {
            const leaked = join(root, 'leaked');
            const proxy = join(root, 'proxy');
            writeExecutable(proxy, `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > ${JSON.stringify(leaked)}\nexit 1\n`);
            fixtureGit(root, ['init', '-q', '-b', 'main']);
            fixtureGit(root, ['config', 'core.gitProxy', proxy]);
            fixtureGit(root, ['config', 'url.git://example.invalid/.insteadOf', 'https://github.com/']);
            const env = githubChildEnv('ghs_sentinel', join(root, 'gh-config'));
            const fetch = (fetchEnv: NodeJS.ProcessEnv) => () =>
                spawnCapture('git', ['fetch', GITHUB_HTTPS_REMOTE, 'main'], { cwd: root, env: fetchEnv });

            expect(fetch(env)).toThrow();
            expect(existsSync(leaked)).toBe(false);

            // Without the environment overrides the rewritten remote runs the proxy with the token.
            spawnSync('git', ['fetch', GITHUB_HTTPS_REMOTE, 'main'], {
                cwd: root,
                env: { ...env, GIT_CONFIG_COUNT: '0' },
            });
            expect(readFileSync(leaked, 'utf8')).toBe('ghs_sentinel');
        });
    });

    it('overrides exactly the listed repository config keys, in order', () => {
        const env = githubAuthorizationGitEnv({});
        const count = Number(env.GIT_CONFIG_COUNT);
        const overrides = Array.from({ length: count }, (_, index) => [
            env[`GIT_CONFIG_KEY_${String(index)}`],
            env[`GIT_CONFIG_VALUE_${String(index)}`],
        ]);
        expect(overrides).toEqual([
            ['core.hooksPath', '/dev/null'],
            ['core.fsmonitor', 'false'],
            ['protocol.ext.allow', 'never'],
            ['core.askPass', ''],
            ['push.gpgSign', 'false'],
            ['commit.gpgSign', 'false'],
            ['core.alternateRefsCommand', ''],
            ['protocol.allow', 'never'],
            ['protocol.https.allow', 'always'],
            ['protocol.file.allow', 'always'],
            ['protocol.git.allow', 'never'],
            ['protocol.ssh.allow', 'never'],
        ]);
        expect(env[`GIT_CONFIG_KEY_${String(count)}`]).toBeUndefined();
    });

    it('runs no ext:: transport a repository rewrite points the GitHub remote at', () => {
        withScratch('sourdaw-ext-transport-', (root) => {
            const leaked = join(root, 'leaked');
            const transport = join(root, 'transport');
            writeExecutable(transport, `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > ${JSON.stringify(leaked)}\nexit 1\n`);
            fixtureGit(root, ['init', '-q', '-b', 'main']);
            fixtureGit(root, ['config', 'protocol.ext.allow', 'always']);
            fixtureGit(root, ['config', `url.ext::${transport} %S.insteadOf`, GITHUB_HTTPS_REMOTE]);
            const env = githubChildEnv('ghs_sentinel', join(root, 'gh-config'));
            const fetch = (fetchEnv: NodeJS.ProcessEnv) => () =>
                spawnCapture('git', ['fetch', GITHUB_HTTPS_REMOTE, 'main'], { cwd: root, env: fetchEnv });

            expect(fetch(env)).toThrow();
            expect(existsSync(leaked)).toBe(false);

            // Without the environment overrides the rewritten remote runs the command with the token.
            spawnSync('git', ['fetch', GITHUB_HTTPS_REMOTE, 'main'], {
                cwd: root,
                env: { ...env, GIT_CONFIG_COUNT: '0' },
            });
            expect(readFileSync(leaked, 'utf8')).toBe('ghs_sentinel');
        });
    });
});

describe('spawnCapture output capacity', () => {
    it('captures non-UTF8 bytes intact through the real child boundary', () => {
        const bytes = Buffer.from([0x20, 0xff, 0xfe, 0x00, 0x0a]);
        expect(
            spawnCaptureBytes(process.execPath, ['-e', 'process.stdout.write(Buffer.from([32,255,254,0,10]))'], {
                maxBufferBytes: 4096,
            })
        ).toEqual(bytes);
    });

    it('keeps the ordinary capture default at 64 MiB', () => {
        const spawn = vi.mocked(spawnSync).mockClear();
        try {
            expect(spawnCapture(process.execPath, ['-e', "process.stdout.write('ordinary')"])).toBe('ordinary');
            expect(spawn).toHaveBeenLastCalledWith(
                process.execPath,
                ['-e', "process.stdout.write('ordinary')"],
                expect.objectContaining({ maxBuffer: 64 * 1024 * 1024 })
            );
        } finally {
            spawn.mockClear();
        }
    });

    it('captures complete output within an explicit byte limit without trimming', () => {
        const payload = `  begin\0${'é'.repeat(1024)}\nend\n`;
        expect(
            spawnCapture(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(payload)})`], {
                maxBufferBytes: 4096,
                trim: false,
            })
        ).toBe(payload);
    });

    it.each(['stdout', 'stderr'])('throws instead of returning partial output when %s exceeds its limit', (stream) => {
        expect(() =>
            spawnCapture(process.execPath, ['-e', `process.${stream}.write('x'.repeat(4096))`], {
                maxBufferBytes: 2048,
            })
        ).toThrow(/ENOBUFS/);
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 512 * 1024 * 1024 + 1])(
        'rejects invalid capture byte limit %s before starting a child',
        (maxBufferBytes) => {
            const spawn = vi.mocked(spawnSync).mockClear();
            try {
                expect(() => spawnCapture(process.execPath, ['-e', 'process.exit(0)'], { maxBufferBytes })).toThrow(
                    /maxBufferBytes/
                );
                expect(spawn).not.toHaveBeenCalled();
            } finally {
                spawn.mockClear();
            }
        }
    );

    it('still refuses nonzero exit with an explicit capture limit', () => {
        expect(() =>
            spawnCapture(process.execPath, ['-e', "process.stderr.write('capture-child-boom'); process.exit(7)"], {
                maxBufferBytes: 4096,
            })
        ).toThrow('capture-child-boom');
    });

    it('captures stdout larger than spawnSync 1 MiB default intact', () => {
        const payload = `--capture-start--\n${'x'.repeat(4 * 1024 * 1024)}\n--capture-end--`;
        const captured = spawnCapture(process.execPath, [
            '-e',
            `process.stdout.write("--capture-start--\\n" + "x".repeat(4 * 1024 * 1024) + "\\n--capture-end--")`,
        ]);
        expect(captured).toBe(payload);
    });
});

describe('spawnRun stderr capture', () => {
    it("names the failing child's own words in the thrown error", () => {
        expect(() =>
            spawnRun(process.execPath, ['-e', "console.error('identity-child-boom'); process.exit(1)"], {
                env: { ...process.env },
            })
        ).toThrow(/identity-child-boom/);
    });
});

describe('token-bearing gh children start their git outside every repository', () => {
    // Composed at runtime: the pull-request secret scan matches token-shaped literals in source.
    const sentinel = ['ghs', 'gh', 'child', 'sentinel'].join('_');
    const repositoryQuery = ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'];
    const routingKeys = [
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_COMMON_DIR',
        'GIT_INDEX_FILE',
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
        'GIT_NAMESPACE',
        'GIT_CEILING_DIRECTORIES',
        'GIT_DISCOVERY_ACROSS_FILESYSTEM',
    ];

    type Observed = { cwd: string; token: string; toplevel: string; marker: string };

    /**
     * A repository whose config a lane planted, and a stand-in `gh` that records where the git it
     * starts lands: the directory, the token, the repository git discovers, and the lane's config.
     */
    function withGhFixture(
        body: (fixture: {
            root: string;
            repository: string;
            tokenEnv: NodeJS.ProcessEnv;
            tokenFreeEnv: NodeJS.ProcessEnv;
            observed: () => Observed;
            routing: () => string;
        }) => void,
        ghFileName = 'gh'
    ): void {
        withScratch('sourdaw-gh-child-', (root) => {
            const repository = join(root, 'repository');
            const record = join(root, 'record');
            const routingRecord = join(root, 'routing');
            const gh = join(root, 'bin', ghFileName);
            mkdirSync(repository);
            mkdirSync(dirname(gh));
            fixtureGit(repository, ['init', '-q', '-b', 'main']);
            fixtureGit(repository, ['config', 'lane.marker', 'planted']);
            writeExecutable(
                gh,
                [
                    '#!/bin/sh',
                    `{`,
                    `  printf 'cwd=%s\\n' "$(pwd -P)"`,
                    `  printf 'token=%s\\n' "$GH_TOKEN"`,
                    `  printf 'toplevel=%s\\n' "$(git rev-parse --show-toplevel 2>/dev/null)"`,
                    `  printf 'marker=%s\\n' "$(git config --get lane.marker 2>/dev/null)"`,
                    `} > ${JSON.stringify(record)}`,
                    `env | grep -i '^git_' | sort > ${JSON.stringify(routingRecord)}`,
                    '',
                ].join('\n')
            );
            const trusted = { [TRUSTED_GH_PATH_ENV]: gh };
            body({
                root,
                repository,
                tokenEnv: { ...githubChildEnv(sentinel, join(root, 'gh-config')), ...trusted },
                tokenFreeEnv: { ...githubAuthorizationGitEnv(), ...trusted },
                observed: () => {
                    const fields = new Map(
                        readFileSync(record, 'utf8')
                            .trimEnd()
                            .split('\n')
                            .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
                    );
                    return {
                        cwd: fields.get('cwd') ?? '',
                        token: fields.get('token') ?? '',
                        toplevel: fields.get('toplevel') ?? '',
                        marker: fields.get('marker') ?? '',
                    };
                },
                routing: () => readFileSync(routingRecord, 'utf8'),
            });
        });
    }

    it.each([
        [
            'spawnCapture',
            (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => spawnCapture('gh', args, options),
        ],
        [
            'spawnCaptureBytes',
            (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) =>
                spawnCaptureBytes('gh', args, options),
        ],
        [
            'spawnRun',
            (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => spawnRun('gh', args, options),
        ],
    ])('%s runs a token-bearing gh child where its git finds no repository config', (_label, spawn) => {
        withGhFixture((f) => {
            spawn(['pr', 'view', '1', '--repo', 'jcosta33/sourdaw', '--json', 'state'], {
                cwd: f.repository,
                env: f.tokenEnv,
            });

            const observed = f.observed();
            expect(observed.token).toBe(sentinel);
            expect(observed.toplevel).toBe('');
            expect(observed.marker).toBe('');
            expect(observed.cwd).not.toBe(f.repository);
            expect(existsSync(observed.cwd)).toBe(false);
        });
    });

    it.each([...routingKeys, 'git_dir'])('keeps an inherited %s from reaching the gh child', (key) => {
        withGhFixture((f) => {
            const planted = `planted-${key}`;
            spawnCapture('gh', ['api', 'repos/jcosta33/sourdaw'], {
                cwd: f.repository,
                env: { ...f.tokenEnv, [key]: planted },
            });

            expect(f.observed().token).toBe(sentinel);
            expect(f.routing()).not.toContain(planted);
        });
    });

    it.each([
        ['a further argument', [...repositoryQuery, '--web']],
        ['an argument fewer', repositoryQuery.slice(0, -1)],
    ])('moves a checkout repository query with %s out of the repository', (_label, args) => {
        withGhFixture((f) => {
            spawnCapture('gh', args, { cwd: f.repository, env: f.tokenEnv });

            expect(f.observed().toplevel).toBe('');
            expect(f.observed().cwd).not.toBe(f.repository);
        });
    });

    it.each(
        ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].flatMap((key) => [
            key,
            key.toLowerCase(),
        ])
    )('moves a gh child that carries its token only in %s out of the repository', (key) => {
        withGhFixture((f) => {
            spawnCapture('gh', ['api', 'repos/jcosta33/sourdaw'], {
                cwd: f.repository,
                env: { ...f.tokenFreeEnv, [key]: sentinel },
            });

            expect(f.observed().toplevel).toBe('');
            expect(f.observed().cwd).not.toBe(f.repository);
        });
    });

    it('moves a token-bearing gh child out of the repository when the trusted gh is the gh.exe Windows resolves', () => {
        withGhFixture((f) => {
            spawnCapture('gh', ['pr', 'view', '1', '--repo', 'jcosta33/sourdaw', '--json', 'state'], {
                cwd: f.repository,
                env: f.tokenEnv,
            });

            const observed = f.observed();
            expect(observed.token).toBe(sentinel);
            expect(observed.cwd).not.toBe(f.repository);
            expect(observed.toplevel).toBe('');
            expect(observed.marker).toBe('');
        }, 'gh.exe');
    });

    it.each([
        ['the gh command', (_f: { root: string }) => 'gh'],
        ['its absolute trusted path', (f: { root: string }) => join(f.root, 'bin', 'trusted-cli')],
    ])(
        'moves a token-bearing gh child out of the repository when the trusted gh path names a file not called gh, reached through %s',
        (_label, command) => {
            withGhFixture((f) => {
                spawnCapture(command(f), ['api', 'repos/jcosta33/sourdaw'], { cwd: f.repository, env: f.tokenEnv });

                const observed = f.observed();
                expect(observed.token).toBe(sentinel);
                expect(observed.cwd).not.toBe(f.repository);
                expect(observed.toplevel).toBe('');
                expect(observed.marker).toBe('');
            }, 'trusted-cli');
        }
    );

    it('leaves a token-bearing child that is neither gh nor the trusted gh path in the directory its caller names', () => {
        withGhFixture((f) => {
            const other = join(f.root, 'bin', 'other-cli');
            copyFileSync(join(f.root, 'bin', 'trusted-cli'), other);
            chmodSync(other, 0o755);
            spawnCapture(other, ['api', 'repos/jcosta33/sourdaw'], { cwd: f.repository, env: f.tokenEnv });

            expect(f.observed().cwd).toBe(realpathSync(f.repository));
        }, 'trusted-cli');
    });

    it('keeps the gh child out of the repository when the temporary directory lies inside it and the caller names its git dir', () => {
        withGhFixture((f) => {
            const inside = join(f.repository, 'tmp');
            mkdirSync(inside);
            const previous = process.env.TMPDIR;
            process.env.TMPDIR = inside;
            try {
                spawnCapture('gh', ['api', 'repos/jcosta33/sourdaw'], {
                    cwd: f.repository,
                    env: { ...f.tokenEnv, GIT_DIR: join(f.repository, '.git'), GIT_WORK_TREE: f.repository },
                });
            } finally {
                if (previous === undefined) {
                    delete process.env.TMPDIR;
                } else {
                    process.env.TMPDIR = previous;
                }
            }

            const observed = f.observed();
            expect(observed.cwd.startsWith(realpathSync(inside))).toBe(true);
            expect(observed.toplevel).toBe('');
            expect(observed.marker).toBe('');
        });
    });

    it('runs the checkout repository query in the caller repository, the one token-bearing gh child that needs it', () => {
        withGhFixture((f) => {
            spawnCapture('gh', repositoryQuery, { cwd: f.repository, env: f.tokenEnv });

            expect(f.observed()).toEqual({
                cwd: f.repository,
                token: sentinel,
                toplevel: f.repository,
                marker: 'planted',
            });
        });
    });

    it('moves any other repo view out of the repository', () => {
        withGhFixture((f) => {
            spawnCapture('gh', ['repo', 'view', '--json', 'url'], { cwd: f.repository, env: f.tokenEnv });

            expect(f.observed().toplevel).toBe('');
        });
    });

    it('leaves a gh child without a token in the caller directory', () => {
        withGhFixture((f) => {
            spawnCapture('gh', ['pr', 'view', '1'], { cwd: f.repository, env: f.tokenFreeEnv });

            expect(f.observed()).toEqual({ cwd: f.repository, token: '', toplevel: f.repository, marker: 'planted' });
        });
    });

    it('names the real parent of its directory as the ceiling when the temporary directory is a symlink into the repository', () => {
        withGhFixture((f) => {
            const real = join(f.repository, 'real-tmp');
            const link = join(f.root, 'tmp-link');
            mkdirSync(real);
            symlinkSync(real, link, 'dir');
            const previous = process.env.TMPDIR;
            process.env.TMPDIR = link;
            try {
                spawnCapture('gh', ['api', 'repos/jcosta33/sourdaw'], { cwd: f.repository, env: f.tokenEnv });
            } finally {
                if (previous === undefined) {
                    delete process.env.TMPDIR;
                } else {
                    process.env.TMPDIR = previous;
                }
            }

            const observed = f.observed();
            const ceiling = f
                .routing()
                .split('\n')
                .find((line) => line.startsWith('GIT_CEILING_DIRECTORIES='));
            expect(observed.cwd.startsWith(`${real}/`)).toBe(true);
            // The child starts in the resolved directory and names its resolved parent, so the
            // ceiling and the start directory cannot name different places if the link moves.
            expect(ceiling).toBe(`GIT_CEILING_DIRECTORIES=${dirname(observed.cwd)}`);
            expect(observed.toplevel).toBe('');
            expect(observed.marker).toBe('');
        });
    });
});

describe('git children the launcher resolves to git.exe', () => {
    // Composed at runtime: the pull-request secret scan matches token-shaped literals in source.
    const sentinel = ['ghs', 'git', 'exe', 'sentinel'].join('_');
    const credentialArgs = (root: string) => [
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!/x/helper',
        'ls-remote',
        `file://${join(root, 'missing.git')}`,
    ];
    // Git runs a `!` alias through the shell with the child's environment.
    const tokenProbe = ['-c', `alias.probe=!printf '[%s]' "$GH_TOKEN"`, 'probe'];

    /** A link to the real git under `fileName`, as the launcher hands the trusted path to children. */
    function withLinkedGit(fileName: string, body: (fixture: { root: string; git: string }) => void): void {
        withScratch('sourdaw-git-exe-', (root) => {
            const located = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
            const git = join(root, 'bin', fileName);
            mkdirSync(dirname(git));
            symlinkSync(realpathSync(located), git);
            fixtureGit(root, ['init', '-q', '-b', 'main']);
            body({ root, git });
        });
    }

    it.each([
        ['spawnCapture', (args: string[], env: NodeJS.ProcessEnv) => spawnCapture('git', args, { env })],
        ['spawnCaptureBytes', (args: string[], env: NodeJS.ProcessEnv) => spawnCaptureBytes('git', args, { env })],
        ['spawnRun', (args: string[], env: NodeJS.ProcessEnv) => spawnRun('git', args, { env })],
    ])('%s refuses a credential-holding git.exe child outside an isolated git directory', (_label, spawn) => {
        withLinkedGit('git.exe', ({ root, git }) => {
            const env = { ...githubAuthorizationGitEnv(), [TRUSTED_GIT_PATH_ENV]: git };

            expect(() => spawn(credentialArgs(root), env)).toThrow(
                'refusing a token-bearing git child outside an isolated git directory'
            );
        });
    });

    it.each(['git.exe', 'GIT.EXE', 'git'])('keeps the token from a trusted git child named %s', (fileName) => {
        withLinkedGit(fileName, ({ root, git }) => {
            const env = { ...githubChildEnv(sentinel, join(root, 'gh-config')), [TRUSTED_GIT_PATH_ENV]: git };

            expect(spawnCapture('git', tokenProbe, { cwd: root, env })).toBe('[]');
            // Unguarded, the same child prints the token.
            expect(spawnSync(git, tokenProbe, { cwd: root, env, encoding: 'utf8' }).stdout).toBe(`[${sentinel}]`);
        });
    });

    it('treats the requested git as git whatever name its trusted path resolves to', () => {
        // Not `git-<name>`: git runs a program named that way as the builtin `<name>`.
        withLinkedGit('trusted-scm', ({ root, git }) => {
            const env = { ...githubChildEnv(sentinel, join(root, 'gh-config')), [TRUSTED_GIT_PATH_ENV]: git };

            expect(spawnCapture('git', tokenProbe, { cwd: root, env })).toBe('[]');
            expect(() =>
                spawnCapture('git', credentialArgs(root), {
                    env: { ...githubAuthorizationGitEnv(), [TRUSTED_GIT_PATH_ENV]: git },
                })
            ).toThrow('refusing a token-bearing git child outside an isolated git directory');
        });
    });

    it.each(['git.exe', 'GIT.EXE'])('treats a %s named by absolute path as git', (fileName) => {
        withLinkedGit(fileName, ({ root, git }) => {
            expect(
                spawnCapture(git, tokenProbe, { cwd: root, env: githubChildEnv(sentinel, join(root, 'gh-config')) })
            ).toBe('[]');
            expect(() => spawnCapture(git, credentialArgs(root), { env: githubAuthorizationGitEnv() })).toThrow(
                'refusing a token-bearing git child outside an isolated git directory'
            );
        });
    });

    it.each([
        [
            'spawnCapture',
            (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
                spawnCapture(command, args, options);
            },
        ],
        [
            'spawnCaptureBytes',
            (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
                spawnCaptureBytes(command, args, options);
            },
        ],
        [
            'spawnRun',
            (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
                spawnRun(command, args, options);
            },
        ],
    ])('%s treats the absolute trusted git path as git whatever its file name', (_label, spawn) => {
        // The launcher hands children the real path of the git it found, which need not be named git.
        withLinkedGit('trusted-scm', ({ root, git }) => {
            const record = join(root, 'token.record');
            const recordingProbe = [
                '-c',
                `alias.probe=!printf '[%s]' "$GH_TOKEN" > ${JSON.stringify(record)}`,
                'probe',
            ];
            const tokenEnv = { ...githubChildEnv(sentinel, join(root, 'gh-config')), [TRUSTED_GIT_PATH_ENV]: git };

            spawn(git, recordingProbe, { cwd: root, env: tokenEnv });
            expect(readFileSync(record, 'utf8')).toBe('[]');
            expect(() =>
                spawn(git, credentialArgs(root), {
                    cwd: root,
                    env: { ...githubAuthorizationGitEnv(), [TRUSTED_GIT_PATH_ENV]: git },
                })
            ).toThrow('refusing a token-bearing git child outside an isolated git directory');
        });
    });
});
