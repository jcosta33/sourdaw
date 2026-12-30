import { fail } from '../prContract.ts';

import { createGhSession, githubAuthorizationGitEnv, type GhSession } from './child-env.ts';
import { spawnCapture, type CommandCapture } from './child-processes.ts';
import {
    clearInheritedGithubEnv,
    loadRoleCredentials,
    type FileReader,
    type RoleCredentials,
} from './credentials-jwt.ts';
import {
    AUTHOR_BOT_NODE_ID,
    AUTHOR_MINT_PERMISSIONS,
    isOrchestratorUserNodeId,
    PUBLISH_AUTHOR_MINT_PERMISSIONS,
    PUBLISH_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    REVIEWER_BOT_NODE_ID,
    REVIEWER_MINT_PERMISSIONS,
    TRACKER_AUTHOR_MINT_PERMISSIONS,
    type MintPermissions,
    type Role,
} from './identity-permissions.ts';
import { mintInstallationToken, type GitHubJsonClient, type MintedInstallation } from './request-retry-mint.ts';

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
