import { REQUIRED_REPOSITORY, isAuthorBotNodeId } from '../githubAppIdentity.ts';
import { fail, PR_STATE } from '../prContract.ts';
import { type PullRequestCloseReceipt, type SupersededPullRequest } from '../supersedePullRequestGh.ts';

export function assertFullCommit(value: unknown, label: string): asserts value is string {
    if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) {
        fail(`${label} must be a full commit SHA`);
    }
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function assertOldBinding(value: SupersededPullRequest, number: number, head: string): void {
    if (value.number !== number || value.repository !== REQUIRED_REPOSITORY) {
        fail(`cannot inspect PR #${number} in ${REQUIRED_REPOSITORY}`);
    }
    if (value.head !== head) {
        fail('supplied head does not match the current pull-request head');
    }
}

export function assertOpen(value: SupersededPullRequest, number: number): void {
    if (value.state !== PR_STATE.OPEN) {
        fail(`PR #${number} is ${value.state.toLowerCase()}`);
    }
}

export function assertReplacementIdentityAndMerge(
    value: SupersededPullRequest,
    number: number,
    old: SupersededPullRequest
): void {
    if (value.number !== number || value.repository !== REQUIRED_REPOSITORY || value.repository !== old.repository) {
        fail(`replacement PR #${number} is not in the required repository`);
    }
    if (value.state !== PR_STATE.MERGED) {
        fail(`replacement PR #${number} is not merged`);
    }
}

export function assertStableOpen(value: SupersededPullRequest, number: number, head: string, base: string): void {
    if (
        value.number !== number ||
        value.repository !== REQUIRED_REPOSITORY ||
        value.state !== PR_STATE.OPEN ||
        value.base !== base
    ) {
        fail(`PR #${number} changed after supersession comment; compensating`);
    }
    if (value.head !== head) {
        fail('pull-request head moved after mutation; compensating');
    }
}

export function assertCloseReceipt(receipt: PullRequestCloseReceipt): void {
    if (typeof receipt.closedAt !== 'string' || receipt.closedAt === '') {
        fail('closePullRequest returned an invalid result');
    }
}

export function isAuthorBotActor(nodeId: unknown, type: unknown): boolean {
    return type === 'Bot' && typeof nodeId === 'string' && isAuthorBotNodeId(nodeId);
}
