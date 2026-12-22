import { isAuthorBotNodeId, REQUIRED_BASE_BRANCH } from './githubAppIdentity.ts';
import { PR_STATE, supersessionReplacement } from './prContract.ts';

/**
 * The one proof that a closed-unmerged pull request was superseded by work that landed on main.
 * `lane:remove` and `branch:prune` both rely on it, so the receipt contract `pr:supersede` writes is
 * read in one place instead of two copies that drift apart.
 */

export type IssueComment = {
    body: string;
    authorNodeId: string | null;
    authorLogin: string | null;
    authorType: string | null;
    createdAt: string | null;
};

export type ReplacementPullRequest = {
    number: number;
    state: string;
    baseRefName: string | null;
    mergedAt: string | null;
};

export type SupersessionReader = {
    comments: (number: number) => IssueComment[];
    reopenedAt: (number: number) => string[];
    replacement: (number: number) => ReplacementPullRequest;
};

export type SupersessionProof = { number: number; mergedAt: string };

export function mergedTimestamp(value: unknown): string | null {
    if (
        typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
        !Number.isFinite(Date.parse(value))
    ) {
        return null;
    }
    // Date.parse normalizes nonexistent dates such as February 30 instead of rejecting them.
    const day = value.slice(0, 10);
    return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day ? value : null;
}

export function restPullRequestState(state: unknown, mergedAt: unknown): string {
    const normalized = typeof state === 'string' ? state.toUpperCase() : 'UNKNOWN';
    if (normalized === PR_STATE.MERGED && mergedTimestamp(mergedAt) === null) {
        return 'UNKNOWN';
    }
    return normalized === PR_STATE.CLOSED && mergedTimestamp(mergedAt) !== null ? PR_STATE.MERGED : normalized;
}

/** The reason the pull request was reopened at or after its receipt, or undefined when it was not. */
function reopenedSinceReceiptReason(
    number: number,
    receiptCreatedAt: string | null,
    reader: SupersessionReader
): string | undefined {
    const receiptAt = mergedTimestamp(receiptCreatedAt);
    if (receiptAt === null) {
        return `PR #${number} supersession receipt has no readable timestamp`;
    }
    for (const reopenedAt of reader.reopenedAt(number)) {
        const reopened = mergedTimestamp(reopenedAt);
        if (reopened === null) {
            return `PR #${number} reopen history has an unreadable timestamp`;
        }
        if (Date.parse(reopened) >= Date.parse(receiptAt)) {
            return `PR #${number} was reopened after its supersession receipt`;
        }
    }
    return undefined;
}

/**
 * A pull request is superseded once it carries exactly one author-bot comment that parses as the
 * receipt `pr:supersede` writes, was not reopened at or after that comment, and the replacement it
 * names is merged into main. Reading the receipt back says where the work went, not that it
 * arrived, so the replacement must itself be merged. Only author-bot comments that parse exactly are
 * counted: another account's lookalike never is, and zero or several counted receipts refuse.
 *
 * Reopening is the only way GitHub moves a closed pull request's head, so a pull request never
 * reopened after its receipt cannot have been pushed to since. The window between posting the
 * receipt and closing, while the pull request is still open, rests on `pr:supersede` verifying the
 * head after it closes the pull request.
 *
 * Returns the proof, or the reason the pull request is not proven superseded. A reader that cannot
 * answer throws instead, which callers must treat as unproven.
 */
export function proveSupersession(number: number, reader: SupersessionReader): SupersessionProof | string {
    const receipts = reader
        .comments(number)
        .filter((comment) => comment.authorType === 'Bot' && isAuthorBotNodeId(comment.authorNodeId))
        .flatMap((comment) => {
            const replacement = supersessionReplacement(comment.body);
            return replacement === undefined ? [] : [{ replacement, createdAt: comment.createdAt }];
        });
    const [receipt] = receipts;
    if (receipts.length !== 1 || receipt === undefined) {
        return `PR #${number} is closed without a supersession receipt`;
    }
    const { replacement } = receipt;
    if (replacement === number) {
        return `PR #${number} names itself as its replacement`;
    }
    const reopenedReason = reopenedSinceReceiptReason(number, receipt.createdAt, reader);
    if (reopenedReason !== undefined) {
        return reopenedReason;
    }
    const landed = reader.replacement(replacement);
    const mergedAt = mergedTimestamp(landed.mergedAt);
    if (landed.number !== replacement || landed.state !== PR_STATE.MERGED || mergedAt === null) {
        return `PR #${number} was superseded by #${replacement}, which is not merged`;
    }
    if (landed.baseRefName !== REQUIRED_BASE_BRANCH) {
        return `PR #${landed.number} is not proven merged into ${REQUIRED_BASE_BRANCH}`;
    }
    return { number: replacement, mergedAt };
}

/** `gh` arguments in, stdout out, bound to the repository by the caller's wrapper. */
export type GhCapture = (args: string[]) => string;

/** The REST fields these readers look at; every value stays unknown until a reader checks it. */
type RestFields = {
    body?: unknown;
    user?: unknown;
    node_id?: unknown;
    login?: unknown;
    type?: unknown;
    created_at?: unknown;
    event?: unknown;
    number?: unknown;
    state?: unknown;
    merged_at?: unknown;
    base?: unknown;
    ref?: unknown;
};

function parseJson(value: string, label: string): unknown {
    try {
        return JSON.parse(value);
    } catch (error) {
        throw new Error(`${label} returned invalid JSON`, { cause: error });
    }
}

function toRecord(value: unknown, label: string): RestFields {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError(`${label} returned an unexpected shape`);
    }
    return Object.fromEntries(Object.entries(value));
}

/** An optional nested object: absent or null reads as empty, any other non-object is refused. */
function nestedRecord(value: unknown, label: string): RestFields {
    return value === null || value === undefined ? {} : toRecord(value, label);
}

/** The items of every page of a `gh api --paginate --slurp` answer, each checked to be an object. */
function pagedRecords(value: string, label: string): RestFields[] {
    const pages = parseJson(value, label);
    if (!Array.isArray(pages)) {
        throw new TypeError(`${label} returned an unexpected shape`);
    }
    return pages.flatMap((page: unknown) => {
        if (!Array.isArray(page)) {
            throw new TypeError(`${label} returned an unexpected shape`);
        }
        return page.map((item: unknown) => toRecord(item, label));
    });
}

function textOrNull(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

export function readPullRequestComments(capture: GhCapture, repository: string, number: number): IssueComment[] {
    const label = 'pull-request comment query';
    const comments = pagedRecords(
        capture(['api', '--paginate', '--slurp', `repos/${repository}/issues/${number}/comments?per_page=100`]),
        label
    );
    return comments.map((comment) => {
        const user = nestedRecord(comment.user, label);
        return {
            body: textOrNull(comment.body) ?? '',
            authorNodeId: textOrNull(user.node_id),
            authorLogin: textOrNull(user.login),
            authorType: textOrNull(user.type),
            createdAt: textOrNull(comment.created_at),
        };
    });
}

export function readPullRequestReopenedAt(capture: GhCapture, repository: string, number: number): string[] {
    const events = pagedRecords(
        capture(['api', '--paginate', '--slurp', `repos/${repository}/issues/${number}/events?per_page=100`]),
        'pull-request event query'
    );
    return events.filter((event) => event.event === 'reopened').map((event) => textOrNull(event.created_at) ?? '');
}

export function readReplacementPullRequest(
    capture: GhCapture,
    repository: string,
    number: number
): ReplacementPullRequest {
    const label = `PR #${number} query`;
    const pullRequest = toRecord(parseJson(capture(['api', `repos/${repository}/pulls/${number}`]), label), label);
    const base = nestedRecord(pullRequest.base, label);
    const answered = pullRequest.number;
    return {
        number: typeof answered === 'number' ? answered : Number.NaN,
        state: restPullRequestState(pullRequest.state, pullRequest.merged_at),
        baseRefName: textOrNull(base.ref),
        mergedAt: mergedTimestamp(pullRequest.merged_at),
    };
}
