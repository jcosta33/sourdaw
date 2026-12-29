import { fail } from '../prContract.ts';

import { assertInstallationToken, createAppJwt } from './credentials-jwt.ts';

import type { MintPermissions } from './identity-permissions.ts';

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

function mintedInstallationGrant(
    minted: { status: number; body: unknown },
    requested: MintPermissions
): { token: string; permissions: Record<string, string> } {
    if (minted.status !== 201 || minted.body === null || typeof minted.body !== 'object') {
        fail('failed to mint GitHub App installation token');
    }
    const payload = minted.body as { token?: unknown; permissions?: unknown };
    if (typeof payload.token !== 'string' || payload.token === '') {
        fail('installation token response is missing token');
    }
    assertInstallationToken(payload.token);
    const permissions = stringRecord(payload.permissions);
    assertMintedPermissions(requested, permissions);
    return { token: payload.token, permissions };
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
    const { token, permissions } = mintedInstallationGrant(minted, input.permissions);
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
            Authorization: `Bearer ${token}`,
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
    return { token, login: actorPayload.login, actorNodeId: actorPayload.node_id, permissions };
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
            fail(`installation token ${name} is ${granted[name] ?? '<missing>'}; expected ${String(expected)}`);
        }
    }
    const requestedNames = new Set(Object.keys(requested));
    for (const [key, level] of Object.entries(granted)) {
        if (!requestedNames.has(key) && level !== 'read' && level !== 'none') {
            fail(`installation token granted ${key}: ${level}`);
        }
    }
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
