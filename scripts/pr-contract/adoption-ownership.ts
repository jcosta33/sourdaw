import {
    ADOPTION_SHA,
    adoptionText,
    parseAdoptedPullRequest,
    type AdoptedPullRequest,
} from './adoption-record.ts';
import { fail } from './shared.ts';

/** A complete all-state branch query plus independent live refs, ending with a fresh PR core. */
export function observeAdoptedPullRequest(
    number: number,
    repository: string,
    authorId: string,
    read: (args: string[]) => string
): AdoptedPullRequest {
    const readCore = (): AdoptedPullRequest => {
        const value: unknown = JSON.parse(read(['api', `repos/${repository}/pulls/${number}`]));
        if (typeof value !== 'object' || value === null) {
            fail('unreadable adopted pull request');
        }
        const row = value as {
            number?: unknown;
            node_id?: unknown;
            state?: unknown;
            merged_at?: unknown;
            user?: { node_id?: unknown; type?: unknown };
            head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } };
            base?: { ref?: unknown; repo?: { full_name?: unknown } };
        };
        if (
            row.number !== number ||
            row.state !== 'open' ||
            row.merged_at !== null ||
            row.user?.node_id !== authorId ||
            row.user.type !== 'Bot' ||
            row.head?.repo?.full_name !== repository ||
            row.base?.repo?.full_name !== repository
        ) {
            fail('adoption requires the exact open same-repository author-App pull request');
        }
        return parseAdoptedPullRequest({
            number,
            id: row.node_id,
            repository,
            authorId,
            branch: row.head.ref,
            head: row.head.sha,
            base: row.base.ref,
        });
    };
    const first = readCore();
    const pages: unknown = JSON.parse(
        read([
            'api',
            '--paginate',
            '--slurp',
            `repos/${repository}/pulls?state=all&head=${encodeURIComponent(`${String(repository.split('/')[0])}:${first.branch}`)}&per_page=100`,
        ])
    );
    if (!Array.isArray(pages) || pages.length === 0 || pages.some((page) => !Array.isArray(page))) {
        fail('incomplete adopted branch candidates');
    }
    const rows: unknown[] = pages.flat();
    if (rows.length !== 1) {
        fail('adopted branch must identify exactly one all-state pull request');
    }
    const candidate = rows[0];
    if (
        typeof candidate !== 'object' ||
        candidate === null ||
        !('number' in candidate) ||
        !('node_id' in candidate) ||
        candidate.number !== number ||
        candidate.node_id !== first.id
    ) {
        fail('adopted branch pull request identity changed');
    }
    const liveRef = (branch: string): string => {
        const value: unknown = JSON.parse(read(['api', `repos/${repository}/git/ref/heads/${branch}`]));
        if (typeof value !== 'object' || value === null) {
            fail('unreadable adopted ref');
        }
        const row = value as { ref?: unknown; object?: { type?: unknown; sha?: unknown } };
        if (row.ref !== `refs/heads/${branch}` || row.object?.type !== 'commit') {
            fail('adopted live ref identity mismatch');
        }
        return adoptionText(row.object.sha, ADOPTION_SHA);
    };
    const head = liveRef(first.branch);
    liveRef(first.base);
    const last = readCore();
    if (JSON.stringify(first) !== JSON.stringify(last) || head !== first.head) {
        fail('adopted pull request moved during observation');
    }
    return first;
}
export function assertAdoptedPullRequest(
    current: AdoptedPullRequest,
    expected: AdoptedPullRequest,
    head: string
): void {
    if (
        current.number !== expected.number ||
        current.id !== expected.id ||
        current.repository !== expected.repository ||
        current.authorId !== expected.authorId ||
        current.branch !== expected.branch ||
        current.base !== expected.base ||
        current.head !== head
    ) {
        fail('adopted pull request identity, base, ref or head changed');
    }
}
