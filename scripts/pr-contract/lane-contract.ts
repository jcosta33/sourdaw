import { isAbsolute, relative, resolve, sep } from 'node:path';

import { CLOSING_REFERENCE_PATTERN } from './pull-request-body.ts';
import { fail } from './shared.ts';

/**
 * The conventional-commit types a change may carry. One list serves three readers: the pull-request
 * title pattern, the type segment of a lane branch, and `lane:open --type`. `style` is deliberately
 * absent from all three.
 */
export const LANE_CHANGE_TYPES = ['feat', 'fix', 'chore', 'docs', 'test', 'refactor', 'perf', 'build', 'ci'] as const;

export type LaneChangeType = (typeof LANE_CHANGE_TYPES)[number];

const LANE_CHANGE_TYPE_ALTERNATION = LANE_CHANGE_TYPES.join('|');
const LANE_CHANGE_TYPE_LIST = LANE_CHANGE_TYPES.join(', ');

/**
 * A title is one line: control characters and Unicode line or paragraph separators are refused in
 * the scope and the description, and the pattern is anchored at both ends, so a newline cannot
 * smuggle a second line (a closing keyword, say) past the check. Format characters (`\p{Cf}`, the
 * emoji zero-width joiner among them) stay allowed.
 */
const TITLE_REFUSED_CHARACTERS = '\\p{Cc}\\p{Zl}\\p{Zp}';
const TITLE_TEXT = `[^${TITLE_REFUSED_CHARACTERS}]`;
const TITLE_SCOPE = `(?:\\([^)${TITLE_REFUSED_CHARACTERS}]+\\))?`;

export const TITLE_PATTERN = new RegExp(`^(?:${LANE_CHANGE_TYPE_ALTERNATION})${TITLE_SCOPE}!?: ${TITLE_TEXT}+$`, 'u');

const CONVENTIONAL_TYPE_PATTERN = new RegExp(
    `^(${LANE_CHANGE_TYPE_ALTERNATION})${TITLE_SCOPE}!?: ${TITLE_TEXT}+$`,
    'u'
);

/** The type a conventional subject or title carries, or `undefined` when it carries none of the allowed ones. */
export function conventionalType(subject: string): LaneChangeType | undefined {
    const captured = CONVENTIONAL_TYPE_PATTERN.exec(subject)?.[1];
    return captured !== undefined && isLaneChangeType(captured) ? captured : undefined;
}

export function isLaneChangeType(value: string): value is LaneChangeType {
    return (LANE_CHANGE_TYPES as readonly string[]).includes(value);
}

/**
 * Validates a `lane:open --type` token. `agent` is refused by name because it is the retired
 * prefix: existing `agent/...` lanes keep working, but no new lane is created under it.
 */
export function assertLaneChangeType(value: string | undefined): LaneChangeType {
    if (value === undefined) {
        fail(
            `lane:open requires --type <type>: the conventional-commit type of the change, one of ${LANE_CHANGE_TYPE_LIST}`
        );
    }
    if (value === 'style') {
        fail(
            `lane type style is not allowed: pull-request titles never use it; choose one of ${LANE_CHANGE_TYPE_LIST}`
        );
    }
    if (value === 'agent') {
        fail(
            `lane type agent is the legacy prefix of existing lanes and is never created; choose one of ${LANE_CHANGE_TYPE_LIST}`
        );
    }
    if (!isLaneChangeType(value)) {
        fail(`unknown lane type ${String(JSON.stringify(value))}: choose one of ${LANE_CHANGE_TYPE_LIST}`);
    }
    return value;
}

/**
 * GitHub pull-request states as the delivery scripts compare them. GraphQL and
 * the normalized snapshots use these exact tokens; raw REST payloads arrive
 * lowercase and are uppercased on ingest before any compare, so one vocabulary
 * covers every script. A compare against a literal copy of one of these is a
 * second spelling of the same wire token — import it instead. Tracker issues
 * are a different vocabulary (`OPEN`/`CLOSED` with state reasons) and are not
 * owned here.
 */
export const PR_STATE = {
    OPEN: 'OPEN',
    MERGED: 'MERGED',
    CLOSED: 'CLOSED',
} as const;

export type PullRequestState = (typeof PR_STATE)[keyof typeof PR_STATE];

/**
 * The retired fixed prefix of author lanes. Lanes opened before branches were named by change type
 * still carry it, so the delivery scripts keep recognizing it; `lane:open` never mints it.
 */
export const LEGACY_LANE_BRANCH_PREFIX = 'agent';

/**
 * Upper bound on a lane branch name. Live branches stay under ~55 characters; the bound keeps a
 * crafted name from growing paths, refs, descriptor keys and log lines without limit.
 */
export const MAX_LANE_BRANCH_LENGTH = 100;

export type LaneBranchPrefix = LaneChangeType | typeof LEGACY_LANE_BRANCH_PREFIX;

export type ParsedLaneBranch = { prefix: LaneBranchPrefix; issue?: number; slug: string };

const LANE_BRANCH_PATTERN = new RegExp(
    `^(${[...LANE_CHANGE_TYPES, LEGACY_LANE_BRANCH_PREFIX].join('|')})/(?:([1-9][0-9]*)/)?([a-z0-9]+(?:-[a-z0-9]+)*)$`
);

/**
 * The one reader of lane branch names. Every delivery script that must decide "is this an author
 * lane, and which issue does it track" goes through it, because the name is untrusted input: a
 * worktree's branch is whatever its creator typed, not what `lane:open` would have minted.
 *
 * The grammar is `<prefix>/<slug>` or `<prefix>/<issue>/<slug>`, nothing else, where
 *   - `<prefix>` is a lane change type or the legacy `agent`, and only the first segment is ever read
 *     as the prefix, so a slug may be `fix` or `agent` without ambiguity (`docs/12/agent`);
 *   - `<issue>` is a positive integer without a leading zero and exists only in the three-segment
 *     form, so `fix/12-beat` is an issueless slug that starts with digits, never issue 12;
 *   - `<slug>` is lowercase alphanumeric words joined by single dashes and is never purely numeric,
 *     so a two-segment `fix/12` is refused and a three-segment `fix/12/34` cannot be read two ways.
 * Anything else, including an unknown prefix such as `style`, any `..`, a leading dash, whitespace,
 * a trailing newline, or a name past `MAX_LANE_BRANCH_LENGTH`, parses to nothing and is not a lane.
 */
export function parseLaneBranch(branch: string): ParsedLaneBranch | undefined {
    if (branch.length > MAX_LANE_BRANCH_LENGTH) {
        return undefined;
    }
    const match = LANE_BRANCH_PATTERN.exec(branch);
    const prefix = match?.[1];
    const slug = match?.[3];
    if (prefix === undefined || !isLaneBranchPrefix(prefix) || slug === undefined || /^[0-9]+$/.test(slug)) {
        return undefined;
    }
    const issueText = match?.[2];
    if (issueText === undefined) {
        return { prefix, slug };
    }
    const issue = Number(issueText);
    return Number.isSafeInteger(issue) ? { prefix, issue, slug } : undefined;
}

function isLaneBranchPrefix(value: string): value is LaneBranchPrefix {
    return value === LEGACY_LANE_BRANCH_PREFIX || isLaneChangeType(value);
}

export function isLaneBranch(branch: string): boolean {
    return parseLaneBranch(branch) !== undefined;
}

/**
 * A pull-request title becomes the squash commit's subject on `main`, and GitHub closes every issue
 * a closing keyword names in a commit message that lands on the default branch. A title therefore
 * never names a closing target, not even the lane's own issue: the body's Related issues line is
 * the one place a closing relationship is written.
 */
export function assertTitleCarriesNoClosingReference(title: string, label: string): void {
    const phrases = Array.from(title.matchAll(CLOSING_REFERENCE_PATTERN), (match) => `"${String(match[0])}"`);
    if (phrases.length > 0) {
        fail(
            `${label} carries an issue-closing reference (${phrases.join(', ')}); the title becomes the ` +
                'squash commit subject, and GitHub closes issues named by closing keywords in commits on ' +
                'main. Rephrase the title and keep the relationship in the body.'
        );
    }
}

/** A conventional subject that names no closing target, the whole contract a title is held to. */
export function assertConventionalSubject(subject: string, label: string): void {
    if (!TITLE_PATTERN.test(subject)) {
        fail(`${label} is not conventional`);
    }
    assertTitleCarriesNoClosingReference(subject, label);
}

export function assertLaneSlug(slug: string): void {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        fail('lane slug must match [a-z0-9]+(?:-[a-z0-9]+)*');
    }
    if (/^[0-9]+$/.test(slug)) {
        fail('lane slug must not be purely numeric; a bare number is read as the issue number');
    }
}

export function laneBranchName(type: LaneChangeType, issue: number | undefined, slug: string): string {
    const branch = issue === undefined ? `${type}/${slug}` : `${type}/${issue}/${slug}`;
    if (!isLaneBranch(branch)) {
        fail(
            `${branch} is not a valid lane branch: at most ${MAX_LANE_BRANCH_LENGTH} characters, ${type}/[<issue>/]<slug>`
        );
    }
    return branch;
}

export function canonicalPath(path: string, resolveExisting: (path: string) => string): string {
    const absolute = resolve(path);
    try {
        return resolveExisting(absolute);
    } catch {
        return absolute;
    }
}

export function containsPath(container: string, candidate: string): boolean {
    const relation = relative(container, candidate);
    return relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation);
}
