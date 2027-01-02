/**
 * Public facade for GitHub App identity and authenticated command helpers. Owners live in dedicated
 * modules; the JSON/GraphQL parsers and trusted-import closure check stay in this entry.
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import { githubAuthorizationGitEnv } from './github-app/child-env.ts';
import { spawnCapture } from './github-app/child-processes.ts';
import { assertTrustedExecutingBlob } from './github-app/trusted-source.ts';
import { fail } from './prContract.ts';

export { tokenFreeGitEnv } from './tokenBearingChildPlacement.ts';

export {
    AUTHOR_BOT_NODE_ID,
    REVIEWER_BOT_NODE_ID,
    ORCHESTRATOR_USER_NODE_ID,
    AUTHOR_BOT_DATABASE_ID,
    AUTHOR_BOT_COMMIT_LOGIN,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_BOT_COMMIT_EMAIL,
    isOrchestratorUserNodeId,
    isHistoricalMergerActor,
    isReviewerBotNodeId,
    isAuthorBotNodeId,
    REQUIRED_REPOSITORY,
    REQUIRED_BASE_BRANCH,
    GITHUB_HTTPS_REMOTE,
    githubAuthenticatedRemote,
    AUTHOR_LOCK_REASON,
    removalLockPid,
    CLEANUP_MINT_PERMISSIONS,
    AUTHOR_MINT_PERMISSIONS,
    PUBLISH_AUTHOR_MINT_PERMISSIONS,
    PUBLISH_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    TRACKER_AUTHOR_MINT_PERMISSIONS,
    REVIEWER_MINT_PERMISSIONS,
    CONFIRM_REVIEWER_MINT_PERMISSIONS,
    SHADOW_REVIEWER_MINT_PERMISSIONS,
    type Role,
    type MintPermissions,
    assertRequiredRepository,
} from './github-app/identity-permissions.ts';

export {
    type RoleCredentials,
    type FileReader,
    roleEnvFileName,
    credentialFilePath,
    parseDotenv,
    clearInheritedGithubEnv,
    loadRoleCredentials,
    createAppJwt,
} from './github-app/credentials-jwt.ts';

export {
    type MintedInstallation,
    type GitHubJsonClient,
    isConnectionLevelFailure,
    GitHubRetriesExhaustedError,
    GitHubWriteOutcomeUnknownError,
    type RetryableGitHubRequestInit,
    withConnectionRetry,
    mintInstallationToken,
} from './github-app/request-retry-mint.ts';

export {
    authenticateRole,
    authorWorkflowWriteRequired,
    type PublishingPermissionClass,
    type PublishingAuthorAuthorization,
    resolvePublishingAuthorAuthorization,
    authenticatePublishingAuthor,
    authenticateTrackerAuthor,
    type OrchestratorAuthenticationInput,
    type OrchestratorAuthentication,
    authenticateOrchestrator,
    authenticateOrchestratorSession,
} from './github-app/authorization.ts';

export { type GhSession, githubAuthorizationGitEnv, createGhSession, githubChildEnv } from './github-app/child-env.ts';

export {
    type CommandCapture,
    gitCredentialHelperPath,
    posixSingleQuote,
    gitCredentialHelperValue,
    gitAuthenticatedArgs,
    spawnCaptureBytes,
    spawnCapture,
    spawnRun,
    trustedChildExecutable,
} from './github-app/child-processes.ts';

export { resolvePrimaryRoot, assertTrustedExecutingBlob } from './github-app/trusted-source.ts';

/**
 * Invalid tree paths and absent blobs return undefined. An unresolvable revision or a failing
 * blob read throws, so it cannot pass for a trusted file.
 */
export function originMainBlob(
    repoRelativePath: string,
    cwd: string = process.cwd(),
    env: NodeJS.ProcessEnv = githubAuthorizationGitEnv(),
    gitCommand: string = 'git',
    revision: string = 'origin/main'
): string | undefined {
    spawnCapture(gitCommand, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], { cwd, env });
    const treePath = repoRelativePath.replaceAll(sep, '/');
    if (
        isAbsolute(repoRelativePath) ||
        treePath === '.' ||
        treePath === '..' ||
        treePath.startsWith('./') ||
        treePath.startsWith('../')
    ) {
        return undefined;
    }

    const expression = `${revision}:${treePath}`;
    try {
        spawnCapture(gitCommand, ['cat-file', '-e', expression], { cwd, env });
    } catch {
        return undefined;
    }
    return spawnCapture(gitCommand, ['show', expression], { cwd, env, trim: false });
}

export type ImportSpecifierScanner = (source: string) => readonly string[];

/**
 * Asserts that the entry and every module it reaches through relative imports, walked from the
 * working tree, are byte-identical to their blobs at the selected revision (default `origin/main`).
 * Paths are taken relative to the directory above the entry's own, where every executable script
 * lives. Every relative import joins the walked set, so none can escape the check; one resolving
 * outside the repository has no blob and refuses. The scanner is injected because the syntax-walking
 * one lives in the launcher, which this module must not import.
 */
export function assertTrustedImportClosure(
    executingFile: string,
    cwd: string,
    scanImportSpecifiers: ImportSpecifierScanner,
    readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
    revision: string = 'origin/main'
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
        assertTrustedExecutingBlob(path, path, originMainBlob(path, cwd, undefined, 'git', revision), source, revision);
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
