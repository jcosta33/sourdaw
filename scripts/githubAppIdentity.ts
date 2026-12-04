import { spawnSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { fail, TRUSTED_GH_PATH_ENV, TRUSTED_GIT_PATH_ENV } from './prContract.ts';
import {
    assertTokenBearingGitChildIsHookFree,
    isGitChild,
    tokenFreeGitEnv,
    withGhChildLocation,
} from './tokenBearingChildPlacement.ts';

export { tokenFreeGitEnv } from './tokenBearingChildPlacement.ts';

export const AUTHOR_BOT_NODE_ID = 'BOT_kgDOEv71mA';
export const REVIEWER_BOT_NODE_ID = 'BOT_kgDOEv74EA';
export const ORCHESTRATOR_USER_NODE_ID = 'MDQ6VXNlcjg5NzgyNzA=';

/**
 * The author bot's git commit identity, as `lane:open` stamps it into lane worktrees. GitHub
 * attributes `users.noreply.github.com` commits by the numeric database id before the `+`, so a
 * login rename keeps every commit attributed to this App while only the display name drifts until
 * this constant is updated — verified against squash commits on `origin/main` authored by both the
 * current slug and the pre-rename slug `jcosta33-author[bot]`, which share database id 318698904.
 * `lane:open` runs offline by design, so the login here is a constant, not an API read.
 */
export const AUTHOR_BOT_DATABASE_ID = 318698904;
export const AUTHOR_BOT_COMMIT_LOGIN = 'hplovecraft208';
export const AUTHOR_BOT_COMMIT_NAME = `${AUTHOR_BOT_COMMIT_LOGIN}[bot]`;
export const AUTHOR_BOT_COMMIT_EMAIL = `${AUTHOR_BOT_DATABASE_ID}+${AUTHOR_BOT_COMMIT_NAME}@users.noreply.github.com`;

export function isOrchestratorUserNodeId(nodeId: string | undefined | null): boolean {
    return nodeId === ORCHESTRATOR_USER_NODE_ID;
}

export function isHistoricalMergerActor(
    nodeId: string | undefined | null,
    actorType: string | undefined | null
): boolean {
    return (
        (actorType === 'Bot' && isAuthorBotNodeId(nodeId)) || (actorType === 'User' && isOrchestratorUserNodeId(nodeId))
    );
}

export function isReviewerBotNodeId(nodeId: string | undefined | null): boolean {
    return nodeId === REVIEWER_BOT_NODE_ID;
}
export function isAuthorBotNodeId(nodeId: string | undefined | null): boolean {
    return nodeId === AUTHOR_BOT_NODE_ID;
}
export const REQUIRED_REPOSITORY = 'jcosta33/sourdaw';
/**
 * The one branch a pull request may target. `lane:publish` opens every pull request against it and
 * `deliver` merges into nothing else, so a base that is not this branch is a retarget the delivery
 * scripts did not make.
 */
export const REQUIRED_BASE_BRANCH = 'main';
export const GITHUB_HTTPS_REMOTE = `https://github.com/${REQUIRED_REPOSITORY}.git`;
export function githubAuthenticatedRemote(token: string): string {
    return `https://x-access-token:${token}@github.com/${REQUIRED_REPOSITORY}.git`;
}
export const AUTHOR_LOCK_REASON = 'active:sourdaw-author';

/**
 * `removeLane` locks a lane `lane-remove:<pid>` for the length of a removal, so that reason records
 * work in flight rather than an owner. It and `AUTHOR_LOCK_REASON` are the only lock reasons lane
 * tooling writes, and both readers of the marker share this one definition: `removeLane` asks
 * whether the pid is still alive, `publishLane` only needs to know the lock names nobody. A pid that
 * is not a safe positive integer is not this marker, so it is treated as an unrecognized reason
 * rather than handed on as a number no caller can act on.
 */
export function removalLockPid(lockReason: string | undefined): number | undefined {
    const captured = /^lane-remove:(\d+)$/.exec(lockReason ?? '')?.[1];
    if (captured === undefined) {
        return undefined;
    }
    const pid = Number(captured);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

export const CLEANUP_MINT_PERMISSIONS = {
    contents: 'read',
    pull_requests: 'read',
    issues: 'read',
} as const;

export const AUTHOR_MINT_PERMISSIONS = {
    contents: 'write',
    pull_requests: 'write',
} as const;

/**
 * Publishing asserts pull-request metadata — `gh label create` and `gh pr edit --add-label`/
 * `--milestone` — which needs issues write on top of the ordinary author scope. Publishing keeps
 * its own sets so no other author command's token is broadened.
 */
export const PUBLISH_AUTHOR_MINT_PERMISSIONS = {
    ...AUTHOR_MINT_PERMISSIONS,
    issues: 'write',
} as const;

export const PUBLISH_AUTHOR_WORKFLOW_MINT_PERMISSIONS = {
    ...PUBLISH_AUTHOR_MINT_PERMISSIONS,
    workflows: 'write',
} as const;

/**
 * When a pull request crosses a lint ledger and no measurement admits it, delivery creates the pair's
 * `ledger-measurement/<head>/<main>` branch, which needs contents write, and dispatches
 * `ledger-measurement.yml` on it, which needs actions write. Only that dispatch path mints this set,
 * in a token of its own, so an ordinary delivery's token never carries actions write.
 */
export const DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS = {
    actions: 'write',
    contents: 'write',
} as const;

/**
 * Delivery merges through the author App, and GitHub refuses an API merge whose committed diff
 * touches `.github/workflows/` unless the merging token carries workflows write (first proven on
 * #5136). Delivery keeps its own set so only a merge whose diff classifies as workflow-scoped
 * mints it, and no publish-scoped issues write rides along.
 */
export const DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS = {
    ...AUTHOR_MINT_PERMISSIONS,
    workflows: 'write',
} as const;

export const TRACKER_AUTHOR_MINT_PERMISSIONS = {
    issues: 'write',
} as const;

export const REVIEWER_MINT_PERMISSIONS = {
    contents: 'read',
    pull_requests: 'write',
} as const;

/**
 * `resolveReviewThread` is gated on repository write access, so thread resolution needs contents
 * write while review publication stays at read. Confirm keeps its own set so no other reviewer
 * command's token is broadened.
 */
export const CONFIRM_REVIEWER_MINT_PERMISSIONS = {
    contents: 'write',
    pull_requests: 'write',
} as const;

/**
 * Posting a commit status is gated on the `statuses` permission, which neither reviewer set above
 * carries: the publication mint is read-only on contents, and confirm's contents write buys thread
 * resolution, not statuses. The shadow status keeps its own set so no other reviewer command's token
 * is broadened.
 */
export const SHADOW_REVIEWER_MINT_PERMISSIONS = {
    contents: 'read',
    pull_requests: 'write',
    statuses: 'write',
} as const;

export type Role = 'author' | 'reviewer';

export type RoleCredentials = {
    appId: string;
    installationId: string;
    privateKey: string;
    sourcePath: string;
};

export type MintPermissions = {
    actions?: 'write';
    contents?: 'read' | 'write';
    pull_requests?: 'read' | 'write';
    issues?: 'read' | 'write';
    workflows?: 'write';
    statuses?: 'write';
};

export type MintedInstallation = {
    token: string;
    login: string;
    actorNodeId: string;
    permissions: Record<string, string>;
};

export type GitHubJsonClient = (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string }
) => Promise<{ status: number; body: unknown }>;

export type FileReader = (path: string) => string;

export type CommandCapture = (command: string, args: string[], cwd?: string) => string;

export type GhSession = {
    configDir: string;
    env: NodeJS.ProcessEnv;
    dispose: () => void;
};

export function roleEnvFileName(role: Role): string {
    return role === 'author' ? '.env.sourdaw-author' : '.env.sourdaw-reviewer';
}

export function credentialFilePath(primaryRoot: string, role: Role): string {
    return join(primaryRoot, roleEnvFileName(role));
}

export function parseDotenv(text: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
            continue;
        }
        const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
        const separator = line.indexOf('=');
        if (separator <= 0) {
            continue;
        }
        const key = line.slice(0, separator).trim();
        const rawValue = line.slice(separator + 1);
        result[key] = unquoteDotenvValue(rawValue);
    }
    return result;
}

export function clearInheritedGithubEnv(env: NodeJS.ProcessEnv = process.env): void {
    for (const key of Object.keys(env)) {
        if (key.startsWith('SOURDAW_GITHUB_APP_') || key.startsWith('GH_') || key.startsWith('GITHUB_')) {
            delete env[key];
        }
    }
}

export function loadRoleCredentials(
    primaryRoot: string,
    role: Role,
    readFile: FileReader = (path) => readFileSync(path, 'utf8')
): RoleCredentials {
    const sourcePath = credentialFilePath(primaryRoot, role);
    let text: string;
    try {
        text = readFile(sourcePath);
    } catch {
        fail(`missing ${role} credentials file: ${sourcePath}`);
    }
    const parsed = parseDotenv(text);
    const appId = parsed.SOURDAW_GITHUB_APP_ID?.trim();
    const installationId = parsed.SOURDAW_GITHUB_APP_INSTALLATION_ID?.trim();
    if (appId === undefined || appId === '' || installationId === undefined || installationId === '') {
        fail(`${role} credentials file is missing SOURDAW_GITHUB_APP_ID or SOURDAW_GITHUB_APP_INSTALLATION_ID`);
    }
    const keyFile = parsed.SOURDAW_GITHUB_APP_PRIVATE_KEY_FILE?.trim();
    let privateKey = parsed.SOURDAW_GITHUB_APP_PRIVATE_KEY;
    if (keyFile !== undefined && keyFile !== '') {
        const keyPath = resolve(primaryRoot, keyFile);
        try {
            privateKey = readFile(keyPath);
        } catch {
            fail(`${role} private key file is unreadable: ${keyPath}`);
        }
    }
    if (privateKey === undefined || privateKey.trim() === '') {
        fail(`${role} credentials file is missing a private key`);
    }
    return { appId, installationId, privateKey: normalizePem(privateKey), sourcePath };
}

export function createAppJwt(
    appId: string,
    privateKey: string,
    nowSeconds: number = Math.floor(Date.now() / 1000)
): string {
    const issuer = Number(appId);
    if (!Number.isSafeInteger(issuer) || issuer <= 0) {
        fail('SOURDAW_GITHUB_APP_ID must be a positive integer');
    }
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(
        JSON.stringify({
            iat: nowSeconds - 60,
            exp: nowSeconds + 540,
            iss: issuer,
        })
    );
    const data = `${header}.${payload}`;
    const signer = createSign('RSA-SHA256');
    signer.update(data);
    return `${data}.${signer.sign(privateKey, 'base64url')}`;
}

/** Waits between attempts; the attempt count is one more than the number of delays. */
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 1000];

const RETRYABLE_CONNECTION_CODES: ReadonlySet<string> = new Set([
    'UND_ERR_SOCKET',
    'UND_ERR_CLOSED',
    'UND_ERR_INFO',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
]);

function errorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return typeof error.code === 'string' ? error.code : undefined;
}

export function isConnectionLevelFailure(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    const codes = [errorCode(error), errorCode(error.cause)];
    if (codes.some((code) => code !== undefined && RETRYABLE_CONNECTION_CODES.has(code))) {
        return true;
    }
    // A coded cause outside the set (UND_ERR_INVALID_ARG, a certificate error) is a defect, not a dropped connection.
    return error instanceof TypeError && error.message === 'fetch failed' && codes.every((code) => code === undefined);
}

const NEVER_SENT_SOCKET_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/**
 * True only when the failure proves the server never processed the request. A GOAWAY does not: undici
 * fails every stream at or below the frame's last-stream-id with the same error, and those may have run.
 */
function requestNeverReachedServer(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    const code = errorCode(error.cause) ?? errorCode(error);
    return code !== undefined && NEVER_SENT_SOCKET_CODES.has(code);
}

const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** Every attempt failed at the connection level or answered 5xx. */
export class GitHubRetriesExhaustedError extends Error {
    override readonly name = 'GitHubRetriesExhaustedError';
}

/**
 * A write failed at the connection level after it may have reached GitHub. The caller must re-read
 * the remote state before deciding whether to repeat it.
 */
export class GitHubWriteOutcomeUnknownError extends Error {
    override readonly name = 'GitHubWriteOutcomeUnknownError';
}

export type RetryableGitHubRequestInit = Parameters<GitHubJsonClient>[1] & {
    /** The caller vouches that repeating the request is harmless; the wrapper does not forward it. */
    repeatable?: boolean;
};

/**
 * Retries connection-level failures and 5xx responses of reads. A write marked repeatable retries
 * connection-level failures like a read but keeps its 5xx response. Any other write is retried only
 * when its failure proves the request was never processed; its other failures are reported as unknown.
 */
export function withConnectionRetry(
    request: GitHubJsonClient,
    delaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS
): (url: string, init: RetryableGitHubRequestInit) => ReturnType<GitHubJsonClient> {
    const attempts = delaysMs.length + 1;
    return async (url, { repeatable = false, ...init }) => {
        const idempotent = IDEMPOTENT_METHODS.has(init.method.toUpperCase());
        const label = `GitHub request ${init.method} ${url}`;
        let lastCause: unknown;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            if (attempt > 1) {
                await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt - 2]));
            }
            try {
                const response = await request(url, init);
                if (response.status < 500 || !idempotent) {
                    return response;
                }
                lastCause = new Error(`GitHub responded with HTTP ${response.status}`);
            } catch (error) {
                if (!isConnectionLevelFailure(error)) {
                    throw error;
                }
                if (!idempotent && !repeatable && !requestNeverReachedServer(error)) {
                    throw new GitHubWriteOutcomeUnknownError(
                        `${label} failed at the connection level and may have been applied; re-read the remote state before repeating it`,
                        { cause: error }
                    );
                }
                lastCause = error;
            }
        }
        throw new GitHubRetriesExhaustedError(`${label} failed after ${attempts} attempts`, { cause: lastCause });
    };
}

export async function mintInstallationToken(input: {
    appId: string;
    installationId: string;
    privateKey: string;
    permissions: MintPermissions;
    expectedActorNodeId: string;
    request?: GitHubJsonClient;
    retryDelaysMs?: readonly number[];
}): Promise<MintedInstallation> {
    const request = withConnectionRetry(input.request ?? defaultGitHubRequest, input.retryDelaysMs);
    const jwt = createAppJwt(input.appId, input.privateKey);
    const minted = await request(
        `https://api.github.com/app/installations/${encodeURIComponent(input.installationId)}/access_tokens`,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${jwt}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ permissions: input.permissions }),
            // A repeated mint only creates a second short-lived token that never leaves this process.
            repeatable: true,
        }
    );
    if (minted.status !== 201 || minted.body === null || typeof minted.body !== 'object') {
        fail('failed to mint GitHub App installation token');
    }
    const payload = minted.body as { token?: unknown; permissions?: unknown };
    if (typeof payload.token !== 'string' || payload.token === '') {
        fail('installation token response is missing token');
    }
    assertInstallationToken(payload.token);
    const permissions = stringRecord(payload.permissions);
    assertMintedPermissions(input.permissions, permissions);
    const app = await request('https://api.github.com/app', {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
        },
    });
    if (app.status !== 200) {
        fail('failed to verify GitHub App identity');
    }
    const slug =
        app.body !== null && typeof app.body === 'object' && 'slug' in app.body && typeof app.body.slug === 'string'
            ? app.body.slug
            : undefined;
    if (slug === undefined || slug === '') {
        fail('GitHub App identity is missing its slug');
    }
    const botLogin = `${slug}[bot]`;
    const actor = await request(`https://api.github.com/users/${encodeURIComponent(botLogin)}`, {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${payload.token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
        },
    });
    const actorPayload =
        actor.body !== null && typeof actor.body === 'object'
            ? (actor.body as { node_id?: unknown; login?: unknown; type?: unknown })
            : undefined;
    if (
        actor.status !== 200 ||
        typeof actorPayload?.node_id !== 'string' ||
        typeof actorPayload.login !== 'string' ||
        actorPayload.type !== 'Bot'
    ) {
        fail(`failed to resolve GitHub App bot actor for ${botLogin}`);
    }
    if (actorPayload.node_id !== input.expectedActorNodeId) {
        fail(
            `minted bot actor ${actorPayload.node_id} (${actorPayload.login}) is not expected actor ${input.expectedActorNodeId}`
        );
    }
    return { token: payload.token, login: actorPayload.login, actorNodeId: actorPayload.node_id, permissions };
}

export async function authenticateRole(input: {
    primaryRoot: string;
    role: Role;
    /** Per-command mint override; only a command whose set the role default cannot serve supplies it. */
    permissions?: MintPermissions;
    readFile?: FileReader;
    request?: GitHubJsonClient;
    env?: NodeJS.ProcessEnv;
}): Promise<{ credentials: RoleCredentials; minted: MintedInstallation; session: GhSession }> {
    return authenticateWithPermissions(
        input,
        input.permissions ?? (input.role === 'author' ? AUTHOR_MINT_PERMISSIONS : REVIEWER_MINT_PERMISSIONS)
    );
}

const AUTHOR_WORKFLOW_PATH_PREFIX = '.github/workflows/';
function committedDiffPathArgs(baseSha: string, headSha: string): string[] {
    return [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--name-only',
        '--no-renames',
        '-z',
        `${baseSha}...${headSha}`,
        '--',
    ];
}

const INHERITED_AUTHORITY_PREFIXES = ['GIT_', 'GH_', 'GITHUB_', 'SOURDAW_GITHUB_APP_', 'NODE_'] as const;

/**
 * Repository config is shared by every lane of the primary checkout, so any lane can plant a program
 * there that a Git child would run with this process's environment. Environment-supplied config ranks
 * with `git -c`, above repository config for the same key, so each fixed-name entry below disarms one
 * such program for every child: the hook directory (`fetch` runs `reference-transaction`), fsmonitor
 * (`status` and `diff` run it), askpass, commit and push signing, and the alternate-refs command fetch
 * negotiation runs for a planted `objects/info/alternates` store. Config-defined hooks
 * (`hook.<name>.command`) ignore `core.hooksPath` and carry a lane-chosen name, so
 * `spawnCapture` and `spawnRun` instead refuse a token-bearing git child while any `hook.*` key is
 * defined.
 *
 * Transports are an allowlist: only `https` (GitHub) and `file` (local remotes) are allowed. A
 * repository-level `protocol.<name>.allow` outranks the general `protocol.allow`, so every transport
 * that runs a program gets its own override: `ext::` runs its command, `ssh` its client, and `git`
 * runs `core.gitProxy`. That proxy key is multi-valued and the repository's value matches first, so
 * no environment value disarms it; refusing the `git` transport is the defence.
 *
 * Keys whose names the lane chooses — a `.gitattributes` filter, a merge or diff driver, a custom
 * `name::` remote helper — and URL-scoped `http.<url>.*` settings cannot be named here. They are kept
 * from the token instead: a git child never receives a GitHub token variable (`tokenFreeGitEnv`), and the only
 * git children that hold a credential, the network transports, run against a script-written git
 * directory (`withIsolatedGitTransport`) and read no lane-writable config.
 * Keeping the token from same-account processes is outside this boundary.
 */
const REPOSITORY_PROGRAM_OVERRIDES = [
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
] as const;

/**
 * Authorization reads use only the repository named by `cwd`. Inherited Git routing can redirect
 * even a local `git diff` through `GIT_DIR` or `GIT_WORK_TREE`, so none of it crosses this boundary;
 * the match ignores case because the environment of a Windows child does. The replacement values
 * disable ambient config, credentials, prompts, SSH, lane-writable `refs/replace` objects, and
 * repository-configured programs for the read.
 *
 * `SOURDAW_TRUSTED_*` deliberately crosses: `trustedChildExecutable` reads the launcher's frozen
 * git and gh paths from the very environment handed to the child.
 */
export function githubAuthorizationGitEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...parent };
    for (const key of Object.keys(env)) {
        const normalizedKey = key.toUpperCase();
        if (
            INHERITED_AUTHORITY_PREFIXES.some((prefix) => normalizedKey.startsWith(prefix)) ||
            normalizedKey === 'SSH_AUTH_SOCK'
        ) {
            delete env[key];
        }
    }
    env.GIT_CONFIG_GLOBAL = '/dev/null';
    env.GIT_CONFIG_SYSTEM = '/dev/null';
    env.GIT_NO_REPLACE_OBJECTS = '1';
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_SSH_COMMAND = '/usr/bin/false';
    env.GIT_SSH = '/usr/bin/false';
    env.GCM_INTERACTIVE = 'never';
    env.GIT_CONFIG_COUNT = String(REPOSITORY_PROGRAM_OVERRIDES.length);
    for (const [index, [key, value]] of REPOSITORY_PROGRAM_OVERRIDES.entries()) {
        env[`GIT_CONFIG_KEY_${String(index)}`] = key;
        env[`GIT_CONFIG_VALUE_${String(index)}`] = value;
    }
    return env;
}

function childEnvironment(isGit: boolean, env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
    return isGit ? tokenFreeGitEnv(env ?? process.env) : env;
}

/**
 * Git's `-z` form is the authority here: it preserves every byte that may occur in a path instead
 * of quoting newlines or other unusual characters. The component check is defense in depth against
 * lookalikes and traversal-shaped input before the exact workflow-directory prefix is considered.
 */
export function authorWorkflowWriteRequired(
    lane: string,
    baseSha: string,
    headSha: string,
    capture?: CommandCapture,
    parentEnv: NodeJS.ProcessEnv = process.env
): boolean {
    const read =
        capture ??
        ((command: string, args: string[], cwd?: string) =>
            spawnCapture(command, args, { cwd, env: githubAuthorizationGitEnv(parentEnv), trim: false }));
    const output = read('git', committedDiffPathArgs(baseSha, headSha), lane);
    if (output === '') {
        return false;
    }
    if (!output.endsWith('\0')) {
        fail('git committed-path diff was not NUL-terminated');
    }
    return output
        .slice(0, -1)
        .split('\0')
        .some((path) => {
            const components = path.split('/');
            const canonical = components.every(
                (component) => component !== '' && component !== '.' && component !== '..'
            );
            return canonical && path.startsWith(AUTHOR_WORKFLOW_PATH_PREFIX);
        });
}

export type PublishingPermissionClass = 'ordinary' | 'workflow';

export type PublishingAuthorAuthorization = {
    lanePath: string;
    branch: string;
    baseSha: string;
    headSha: string;
    permissionClass: PublishingPermissionClass;
};

export function resolvePublishingAuthorAuthorization(
    lane: { path: string; branch: string },
    baseSha: string,
    capture?: CommandCapture,
    parentEnv: NodeJS.ProcessEnv = process.env
): PublishingAuthorAuthorization {
    const read =
        capture ??
        ((command: string, args: string[], cwd?: string) =>
            spawnCapture(command, args, { cwd, env: githubAuthorizationGitEnv(parentEnv), trim: false }));
    const headSha = read('git', ['rev-parse', '--verify', 'HEAD^{commit}'], lane.path).trim();
    if (!/^[0-9a-f]{40,64}$/.test(headSha)) {
        fail('publishing lane HEAD did not resolve to a commit');
    }
    if (!/^[0-9a-f]{40,64}$/.test(baseSha)) {
        fail('publishing base did not resolve to a commit');
    }
    const permissionClass = authorWorkflowWriteRequired(lane.path, baseSha, headSha, read, parentEnv)
        ? 'workflow'
        : 'ordinary';
    return { lanePath: lane.path, branch: lane.branch, baseSha, headSha, permissionClass };
}

/**
 * Publishing and delivery are the only author operations allowed to acquire workflow authority,
 * and neither caller can supply permissions: publishing derives the fixed scope directly from its
 * locked lane's committed Git diff before credentials are loaded or a token is minted, and
 * delivery derives it from the pull request's committed merge diff through the same
 * `authorWorkflowWriteRequired` predicate before any remote mutation.
 */
export async function authenticatePublishingAuthor(input: {
    primaryRoot: string;
    lane: { path: string; branch: string };
    baseSha: string;
    readFile?: FileReader;
    request?: GitHubJsonClient;
    env?: NodeJS.ProcessEnv;
    capture?: CommandCapture;
}): Promise<{
    credentials: RoleCredentials;
    minted: MintedInstallation;
    session: GhSession;
    authorization: PublishingAuthorAuthorization;
}> {
    const authorization = resolvePublishingAuthorAuthorization(input.lane, input.baseSha, input.capture, input.env);
    const authentication = await authenticateWithPermissions(
        { ...input, role: 'author' },
        authorization.permissionClass === 'workflow'
            ? PUBLISH_AUTHOR_WORKFLOW_MINT_PERMISSIONS
            : PUBLISH_AUTHOR_MINT_PERMISSIONS
    );
    return { ...authentication, authorization };
}

async function authenticateWithPermissions(
    input: {
        primaryRoot: string;
        role: Role;
        readFile?: FileReader;
        request?: GitHubJsonClient;
        env?: NodeJS.ProcessEnv;
    },
    permissions: MintPermissions
): Promise<{ credentials: RoleCredentials; minted: MintedInstallation; session: GhSession }> {
    const env = input.env ?? process.env;
    clearInheritedGithubEnv(env);
    const credentials = loadRoleCredentials(input.primaryRoot, input.role, input.readFile);
    const minted = await mintInstallationToken({
        appId: credentials.appId,
        installationId: credentials.installationId,
        privateKey: credentials.privateKey,
        permissions,
        expectedActorNodeId: input.role === 'author' ? AUTHOR_BOT_NODE_ID : REVIEWER_BOT_NODE_ID,
        request: input.request,
    });
    return { credentials, minted, session: createGhSession(minted.token, env) };
}

export async function authenticateTrackerAuthor(input: {
    primaryRoot: string;
    readFile?: FileReader;
    request?: GitHubJsonClient;
    env?: NodeJS.ProcessEnv;
}): Promise<{ credentials: RoleCredentials; minted: MintedInstallation; session: GhSession }> {
    const env = input.env ?? process.env;
    clearInheritedGithubEnv(env);
    const credentials = loadRoleCredentials(input.primaryRoot, 'author', input.readFile);
    const minted = await mintInstallationToken({
        appId: credentials.appId,
        installationId: credentials.installationId,
        privateKey: credentials.privateKey,
        permissions: TRACKER_AUTHOR_MINT_PERMISSIONS,
        expectedActorNodeId: AUTHOR_BOT_NODE_ID,
        request: input.request,
    });
    return { credentials, minted, session: createGhSession(minted.token, env) };
}

export function createGhSession(token: string, parent: NodeJS.ProcessEnv = process.env): GhSession {
    const configDir = mkdtempSync(join(tmpdir(), 'sourdaw-gh-'));
    return {
        configDir,
        env: githubChildEnv(token, configDir, parent),
        dispose: () => {
            rmSync(configDir, { recursive: true, force: true });
        },
    };
}

export type OrchestratorAuthenticationInput = {
    env?: NodeJS.ProcessEnv;
    capture?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => string;
};

export type OrchestratorAuthentication = { minted: { actorNodeId: string }; session: GhSession };

export function authenticateOrchestrator(
    input: OrchestratorAuthenticationInput = {}
): Promise<OrchestratorAuthentication> {
    // The executor runs synchronously, so a refused credential still rejects rather than throws.
    return new Promise((resolve) => {
        resolve(authenticateOrchestratorSession(input));
    });
}

/**
 * The orchestrator credential resolves through synchronous captures alone, so the verification is
 * exposed in both spellings from one body: `authenticateOrchestrator` for the awaiting callers, and
 * this one for callers whose own boundary cannot await. Both accept only the immutable orchestrator
 * actor, so neither is a weaker door than the other.
 */
export function authenticateOrchestratorSession(
    input: OrchestratorAuthenticationInput = {}
): OrchestratorAuthentication {
    const env = githubAuthorizationGitEnv(input.env ?? process.env);
    const capture = input.capture ?? spawnCapture;
    let token: string;
    try {
        // The login selects a stored credential; only the immutable API identity grants authority.
        token = capture('gh', ['auth', 'token', '--hostname', 'github.com', '--user', 'jcosta33'], { env }).trim();
        if (token === '') {
            fail('stored orchestrator authentication is empty');
        }
    } catch {
        return fail('cannot read stored orchestrator authentication');
    }
    const session = createGhSession(token, env);
    try {
        const actor: unknown = JSON.parse(
            capture('gh', ['api', '--hostname', 'github.com', 'user'], { env: session.env })
        );
        if (
            typeof actor !== 'object' ||
            actor === null ||
            !('type' in actor) ||
            actor.type !== 'User' ||
            !('node_id' in actor) ||
            typeof actor.node_id !== 'string' ||
            !isOrchestratorUserNodeId(actor.node_id)
        ) {
            fail('invalid orchestrator identity');
        }
        return { minted: { actorNodeId: actor.node_id }, session };
    } catch {
        session.dispose();
        return fail('cannot verify orchestrator authentication');
    }
}

export function githubChildEnv(
    token: string,
    configDir: string,
    parent: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
    return { ...githubAuthorizationGitEnv(parent), GH_TOKEN: token, GH_CONFIG_DIR: configDir };
}

export function gitCredentialHelperPath(helperDir: string): string {
    return resolve(helperDir, 'git-credential-github');
}

export function posixSingleQuote(text: string): string {
    return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * Git runs a helper that starts with an absolute path verbatim through the shell, so a directory
 * holding a space splits the command. A leading `!` makes the quoted text the shell command instead
 * (`git help credentials`); quoting without it would send the value to the `git credential-` rule.
 */
export function gitCredentialHelperValue(helperPath: string): string {
    return `!${posixSingleQuote(helperPath)}`;
}

export function gitAuthenticatedArgs(token: string, helperDir: string, args: string[]): string[] {
    const helperPath = installGitCredentialHelper(helperDir, token);
    return ['-c', 'credential.helper=', '-c', `credential.helper=${gitCredentialHelperValue(helperPath)}`, ...args];
}

const DEFAULT_CAPTURE_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_CAPTURE_BUFFER_BYTES = 512 * 1024 * 1024;

type CaptureOptions = {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    maxBufferBytes?: number;
};

export function spawnCaptureBytes(command: string, args: string[], options: CaptureOptions = {}): Buffer {
    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_CAPTURE_BUFFER_BYTES;
    if (!Number.isSafeInteger(maxBufferBytes) || maxBufferBytes <= 0 || maxBufferBytes > MAX_CAPTURE_BUFFER_BYTES) {
        throw new RangeError(`maxBufferBytes must be a positive safe integer at most ${MAX_CAPTURE_BUFFER_BYTES}`);
    }
    const childCommand = trustedChildExecutable(command, options.env ?? process.env);
    const cwd = options.cwd ?? process.cwd();
    assertTokenBearingGitChildIsHookFree(
        command,
        childCommand,
        args,
        cwd,
        options.env ?? process.env,
        githubAuthorizationGitEnv({})
    );
    const result = withGhChildLocation(childCommand, args, cwd, options.env, (location) =>
        spawnSync(childCommand, args, {
            cwd: location.cwd,
            env: childEnvironment(isGitChild(command, options.env ?? process.env), location.env),
            // Ordinary commands retain 64 MiB; full review diffs explicitly request bounded headroom.
            // Overflow still throws through result.error rather than returning a partial capture.
            maxBuffer: maxBufferBytes,
            shell: false,
            input: options.input,
        })
    );
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(
            result.stderr.toString('utf8').trim() || `${childCommand} failed with exit ${result.status ?? 'signal'}`
        );
    }
    return result.stdout;
}

export function spawnCapture(
    command: string,
    args: string[],
    options: CaptureOptions & { trim?: boolean } = {}
): string {
    const stdout = spawnCaptureBytes(command, args, options).toString('utf8');
    return options.trim === false ? stdout : stdout.trim();
}

export function spawnRun(
    command: string,
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): void {
    const childCommand = trustedChildExecutable(command, options.env ?? process.env);
    const cwd = options.cwd ?? process.cwd();
    assertTokenBearingGitChildIsHookFree(
        command,
        childCommand,
        args,
        cwd,
        options.env ?? process.env,
        githubAuthorizationGitEnv({})
    );
    const result = withGhChildLocation(childCommand, args, cwd, options.env, (location) =>
        spawnSync(childCommand, args, {
            cwd: location.cwd,
            env: childEnvironment(isGitChild(command, options.env ?? process.env), location.env),
            // Captured stderr keeps a failing child's own words in the thrown error (#4344).
            stdio: ['inherit', 'inherit', 'pipe'],
            maxBuffer: 64 * 1024 * 1024,
            shell: false,
        })
    );
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.stderr !== null && result.stderr.length > 0) {
        console.error(result.stderr.toString().trim());
    }
    if (result.status !== 0) {
        const stderr = result.stderr === null ? '' : result.stderr.toString().trim();
        if (stderr !== '') {
            throw new Error(`${childCommand} failed with exit ${result.status ?? 'signal'}: ${stderr}`);
        }
        throw new Error(`${childCommand} failed with exit ${result.status ?? 'signal'}`);
    }
}

export function trustedChildExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
    let trustedPath: string | undefined;
    if (command === 'git') {
        trustedPath = env[TRUSTED_GIT_PATH_ENV];
    } else if (command === 'gh') {
        trustedPath = env[TRUSTED_GH_PATH_ENV];
    }
    if (trustedPath === undefined) {
        return command;
    }
    if (!isAbsolute(trustedPath)) {
        fail(`trusted ${command} executable path is not absolute`);
    }
    return trustedPath;
}

export function resolvePrimaryRoot(
    capture: (command: string, args: string[], cwd?: string) => string = (command, args, cwd) =>
        spawnCapture(command, args, { cwd }),
    cwd: string = process.cwd(),
    resolveExisting: (path: string) => string = realpathSync
): string {
    const common = capture('git', ['rev-parse', '--git-common-dir'], cwd).trim();
    const absolute = isAbsolute(common) ? common : resolve(cwd, common);
    return dirname(resolveExisting(absolute));
}

export function originMainBlob(
    repoRelativePath: string,
    cwd: string = process.cwd(),
    env?: NodeJS.ProcessEnv,
    gitCommand: string = 'git',
    revision: string = 'origin/main'
): string | undefined {
    // Only an absent path at a readable revision means "no blob"; an unresolvable revision or a
    // failing git throws here, so it can never pass for a missing file.
    spawnCapture(gitCommand, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], { cwd, env });
    try {
        spawnCapture(gitCommand, ['cat-file', '-e', `${revision}:${repoRelativePath}`], { cwd, env });
    } catch {
        return undefined;
    }
    return spawnCapture(gitCommand, ['show', `${revision}:${repoRelativePath}`], { cwd, env, trim: false });
}

export function assertTrustedExecutingBlob(
    repoRelativePath: string,
    executingFile: string,
    originBlob: string | undefined,
    executingSource: string = readFileSync(executingFile, 'utf8')
): void {
    if (originBlob === undefined) {
        fail(`${repoRelativePath} has no blob on origin/main; refusing to run an unverifiable copy`);
    }
    if (originBlob !== executingSource) {
        fail(`${repoRelativePath} does not match origin/main; refusing to run a mutated copy`);
    }
}

export type ImportSpecifierScanner = (source: string) => readonly string[];

/**
 * Asserts that the entry and every module it reaches through relative imports, walked from the
 * working tree, are byte-identical to their `origin/main` blobs. Paths are taken relative to the
 * directory above the entry's own, where every executable script lives. Every relative import joins
 * the walked set, so none can escape the check; one resolving outside the repository has no blob and
 * refuses. The scanner is injected because the syntax-walking one lives in the launcher, which this
 * module must not import.
 */
export function assertTrustedImportClosure(
    executingFile: string,
    cwd: string,
    scanImportSpecifiers: ImportSpecifierScanner,
    readFile: (path: string) => string = (path) => readFileSync(path, 'utf8')
): void {
    const repositoryRoot = dirname(dirname(executingFile));
    const sources = new Map<string, string>();
    const pending = [relative(repositoryRoot, executingFile)];
    while (pending.length > 0) {
        const path = pending.pop();
        if (path === undefined || sources.has(path)) {
            continue;
        }
        const source = readFile(join(repositoryRoot, path));
        sources.set(path, source);
        for (const specifier of scanImportSpecifiers(source)) {
            if (specifier.startsWith('.')) {
                pending.push(join(dirname(path), specifier));
            }
        }
    }
    for (const [path, source] of sources) {
        assertTrustedExecutingBlob(path, path, originMainBlob(path, cwd), source);
    }
}

export function assertRequiredRepository(nameWithOwner: string): void {
    if (nameWithOwner !== REQUIRED_REPOSITORY) {
        fail(`refusing to operate on ${nameWithOwner}; expected ${REQUIRED_REPOSITORY}`);
    }
}

export function parseJson<Value>(value: string, label: string): Value {
    try {
        return JSON.parse(value) as Value;
    } catch (error) {
        throw new Error(`${label} returned invalid JSON`, { cause: error });
    }
}

export function parseGraphqlResponse<Value>(value: string, label: string): Value {
    const response = parseJson<unknown>(value, label);
    if (typeof response !== 'object' || response === null || Array.isArray(response)) {
        fail(`${label} returned an invalid GraphQL envelope`);
    }
    const envelope = response as { data?: unknown; errors?: unknown };
    if (!Object.hasOwn(envelope, 'data') || Object.hasOwn(envelope, 'errors')) {
        fail(`${label} returned an invalid GraphQL envelope`);
    }
    return response as Value;
}

async function defaultGitHubRequest(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string }
): Promise<{ status: number; body: unknown }> {
    const response = await fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
    });
    const text = await response.text();
    if (text.trim() === '') {
        return { status: response.status, body: null };
    }
    try {
        return { status: response.status, body: JSON.parse(text) as unknown };
    } catch (error) {
        throw new Error('GitHub returned invalid JSON', { cause: error });
    }
}

function unquoteDotenvValue(rawValue: string): string {
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
        return rawValue
            .slice(1, -1)
            .replaceAll('\\n', '\n')
            .replaceAll('\\t', '\t')
            .replaceAll('\\"', '"')
            .replaceAll('\\\\', '\\');
    }
    if (rawValue.length >= 2 && rawValue.startsWith("'") && rawValue.endsWith("'")) {
        return rawValue.slice(1, -1);
    }
    return rawValue;
}

function normalizePem(value: string): string {
    return value.replaceAll('\\n', '\n').trim();
}

function assertMintedPermissions(requested: MintPermissions, granted: Record<string, string>): void {
    if (requested.contents === 'read' && granted.contents === 'write') {
        fail('reviewer installation token granted contents: write');
    }
    if (requested.actions === 'write' && granted.actions !== 'write') {
        fail(
            `installation token actions is ${granted.actions ?? '<missing>'}; deliver needs actions: write to ` +
                'dispatch ledger-measurement.yml, so the author App installation must grant Actions write'
        );
    }
    for (const [name, expected] of Object.entries(requested)) {
        if (granted[name] !== expected) {
            fail(`installation token ${name} is ${granted[name] ?? '<missing>'}; expected ${expected}`);
        }
    }
    const requestedNames = new Set(Object.keys(requested));
    for (const [key, level] of Object.entries(granted)) {
        if (!requestedNames.has(key) && level !== 'read' && level !== 'none') {
            fail(`installation token granted ${key}: ${level}`);
        }
    }
}

function assertInstallationToken(token: string): void {
    if (!/^ghs_[A-Za-z0-9._-]+$/.test(token)) {
        fail('GitHub App installation token must be ghs_ followed by alphanumeric, dot, hyphen, or underscore');
    }
}

function gitCredentialHelperSource(token: string): string {
    return [
        '#!/bin/sh',
        'set -eu',
        'protocol=',
        'host=',
        'while IFS= read -r line || [ -n "$line" ]; do',
        '    case "$line" in',
        '        protocol=*) protocol=${line#protocol=} ;;',
        '        host=*) host=${line#host=} ;;',
        "        '') break ;;",
        '    esac',
        'done',
        'if [ "${1-}" = get ] && [ "$protocol" = https ] && [ "$host" = github.com ]; then',
        `    printf 'username=x-access-token\\npassword=%s\\n' '${token}'`,
        'fi',
        '',
    ].join('\n');
}

function installGitCredentialHelper(helperDir: string, token: string): string {
    assertInstallationToken(token);
    const helperPath = gitCredentialHelperPath(helperDir);
    writeFileSync(helperPath, gitCredentialHelperSource(token), { encoding: 'utf8', mode: 0o700 });
    chmodSync(helperPath, 0o700);
    return helperPath;
}

function stringRecord(value: unknown): Record<string, string> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return {};
    }
    const result: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === 'string') {
            result[key] = entry;
        }
    }
    return result;
}

function base64Url(value: string): string {
    return Buffer.from(value).toString('base64url');
}
