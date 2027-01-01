import { isDeepStrictEqual } from 'node:util';

import {
    parseFindingLineage,
    renderFindingLineage,
    type FindingLineage,
    type LineageFinding,
} from './findingLineage.ts';
import { isAuthorBotNodeId } from './githubAppIdentity.ts';
import { fail, PR_STATE } from './prContract.ts';
import { readDeliveryRecoveryReceipt } from './pullRequestMutationLock.ts';
import { isDecimalId, type IssueComment } from './supersedePullRequestGh.ts';

export type StaleLineageRecovery = { recoveredOwnerOid: string };

export type SupersedePullRequestArgs = {
    oldNumber?: number;
    head?: string;
    replacementNumber?: number;
    supersededParentNumber?: number;
    parentReplacementNumber?: number;
    lineagePath?: string;
    recoverStaleLineageOwner?: string;
    help: boolean;
    inspection?: { parentNumber: number; head: string; replacementNumber: number };
};

const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const OID_PATTERN_INSENSITIVE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/iu;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;
const LOWER_SHA_PATTERN = /^[0-9a-f]{40}$/;

const RECOVERY_RECEIPT_KEYS = [
    'version',
    'number',
    'ownerOid',
    'adoptedOwnerOid',
    'ownerPhase',
    'ownerEpoch',
    'state',
    'head',
    'mergedByActorNodeId',
    'receiptIds',
] as const;

function isAuthorBotActor(nodeId: unknown, type: unknown): boolean {
    return type === 'Bot' && typeof nodeId === 'string' && isAuthorBotNodeId(nodeId);
}

function compareComments(left: IssueComment, right: IssueComment): number {
    const difference = BigInt(left.fullDatabaseId) - BigInt(right.fullDatabaseId);
    if (difference === 0n) {
        return left.id.localeCompare(right.id);
    }
    return difference < 0n ? -1 : 1;
}

function sortedUniqueFindingIds(ids: readonly string[]): string[] {
    return [...new Set(ids)].sort((left, right) => left.localeCompare(right));
}

export function parseRecoverStaleLineageArg(
    args: string[],
    usage: string
): { baseArgs: string[]; recoverStaleLineageOwner?: string } {
    if (args.length < 2 || args[args.length - 2] !== '--recover-stale-lineage') {
        return { baseArgs: args };
    }
    const candidateOwnerOid = args[args.length - 1];
    if (candidateOwnerOid === undefined || !OID_PATTERN_INSENSITIVE.test(candidateOwnerOid)) {
        fail(usage);
    }
    return { baseArgs: args.slice(0, -2), recoverStaleLineageOwner: candidateOwnerOid.toLowerCase() };
}

function parseInspectionArgs(args: string[]): SupersedePullRequestArgs {
    const parentNumber = Number(args[2]);
    const replacementNumber = Number(args[6]);
    const head = args[4];
    if (
        args.length !== 7 ||
        args[1] !== '--parent-pr' ||
        args[3] !== '--expected-head' ||
        args[5] !== '--replacement' ||
        !POSITIVE_INT_PATTERN.test(args[2] ?? '') ||
        !POSITIVE_INT_PATTERN.test(args[6] ?? '') ||
        !Number.isSafeInteger(parentNumber) ||
        !Number.isSafeInteger(replacementNumber) ||
        parentNumber === replacementNumber ||
        head === undefined ||
        !LOWER_SHA_PATTERN.test(head)
    ) {
        fail('invalid native parent completion inspection arguments');
    }
    return { help: false, inspection: { parentNumber, head, replacementNumber } };
}

function parseSafePrNumber(value: string | undefined, usage: string): number {
    if (value === undefined || !POSITIVE_INT_PATTERN.test(value)) {
        fail(usage);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
        fail(usage);
    }
    return parsed;
}

function assertDistinctPrNumbers(
    oldNumber: number,
    replacementNumber: number,
    supersededParentNumber: number | undefined,
    parentReplacementNumber: number | undefined,
    usage: string
): void {
    const seen = new Set([oldNumber, replacementNumber]);
    if (supersededParentNumber !== undefined) {
        seen.add(supersededParentNumber);
    }
    if (parentReplacementNumber !== undefined) {
        seen.add(parentReplacementNumber);
    }
    const expected =
        2 + (supersededParentNumber === undefined ? 0 : 1) + (parentReplacementNumber === undefined ? 0 : 1);
    if (seen.size !== expected) {
        fail(usage);
    }
}

function assertSupersedeBaseFlagShape(
    baseArgs: string[],
    carriesParent: boolean,
    carriesParentReplacement: boolean,
    usage: string
): string {
    const lineagePath = baseArgs[baseArgs.length - 1];
    if (
        (baseArgs.length !== 7 && !carriesParent) ||
        baseArgs[1] !== '--head' ||
        baseArgs[3] !== '--replacement' ||
        (carriesParent && baseArgs[5] !== '--superseded-parent') ||
        (carriesParentReplacement && baseArgs[7] !== '--parent-replacement') ||
        baseArgs[baseArgs.length - 2] !== '--lineage' ||
        baseArgs[2] === undefined ||
        !COMMIT_SHA_PATTERN.test(baseArgs[2]) ||
        lineagePath === undefined ||
        lineagePath.trim() === '' ||
        lineagePath === '--recover-stale-lineage'
    ) {
        fail(usage);
    }
    return lineagePath;
}

export function parseSupersedeInvocationArgs(args: string[], usage: string): SupersedePullRequestArgs {
    if (args[0] === '--inspect-parent-completion') {
        return parseInspectionArgs(args);
    }
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const { baseArgs, recoverStaleLineageOwner } = parseRecoverStaleLineageArg(args, usage);
    const carriesParentReplacement = baseArgs.length === 11;
    const carriesParent = baseArgs.length === 9 || carriesParentReplacement;
    const lineagePath = assertSupersedeBaseFlagShape(baseArgs, carriesParent, carriesParentReplacement, usage);
    const oldNumber = parseSafePrNumber(baseArgs[0], usage);
    const replacementNumber = parseSafePrNumber(baseArgs[4], usage);
    const supersededParentNumber = carriesParent ? parseSafePrNumber(baseArgs[6], usage) : undefined;
    const parentReplacementNumber = carriesParentReplacement ? parseSafePrNumber(baseArgs[8], usage) : undefined;
    assertDistinctPrNumbers(oldNumber, replacementNumber, supersededParentNumber, parentReplacementNumber, usage);
    return {
        oldNumber,
        head: baseArgs[2],
        replacementNumber,
        supersededParentNumber,
        parentReplacementNumber,
        lineagePath,
        recoverStaleLineageOwner,
        help: false,
    };
}

function assertRecoveryReceiptShape(raw: unknown, number: number): Record<string, unknown> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        fail(`PR #${number} stale finding lineage recovery receipt is malformed`);
    }
    const record = raw as Record<string, unknown>;
    const actualKeys = Object.keys(record);
    if (
        actualKeys.length !== RECOVERY_RECEIPT_KEYS.length ||
        actualKeys.some((key) => !(RECOVERY_RECEIPT_KEYS as readonly string[]).includes(key))
    ) {
        fail(`PR #${number} stale finding lineage recovery receipt has unexpected keys`);
    }
    return record;
}

function assertRecoveryReceiptBinding(
    record: Record<string, unknown>,
    number: number,
    expectedHead: string,
    normalizedOwnerOid: string
): void {
    if (record.version !== 1 || record.number !== number || record.ownerOid !== normalizedOwnerOid) {
        fail(`PR #${number} stale finding lineage recovery receipt does not match owner ${normalizedOwnerOid}`);
    }
    if (
        typeof record.adoptedOwnerOid !== 'string' ||
        !OID_PATTERN.test(record.adoptedOwnerOid) ||
        record.adoptedOwnerOid.length !== normalizedOwnerOid.length ||
        record.adoptedOwnerOid === normalizedOwnerOid
    ) {
        fail(`PR #${number} stale finding lineage recovery receipt adopted owner is malformed`);
    }
    if (record.ownerPhase !== 'remote-mutation-attempted') {
        fail(`PR #${number} stale finding lineage recovery requires a remote-mutation-attempted lock recovery receipt`);
    }
    if (typeof record.ownerEpoch !== 'number' || !Number.isSafeInteger(record.ownerEpoch) || record.ownerEpoch <= 0) {
        fail(`PR #${number} stale finding lineage recovery receipt owner epoch is malformed`);
    }
    if (record.state !== PR_STATE.OPEN) {
        fail(`PR #${number} stale finding lineage recovery requires an OPEN lock recovery receipt`);
    }
    if (
        typeof record.head !== 'string' ||
        !LOWER_SHA_PATTERN.test(record.head) ||
        record.head !== expectedHead.toLowerCase()
    ) {
        fail(`PR #${number} stale finding lineage recovery receipt head does not match ${expectedHead}`);
    }
    if (record.mergedByActorNodeId !== null) {
        fail(`PR #${number} stale finding lineage recovery receipt records a merge actor`);
    }
    if (!Array.isArray(record.receiptIds) || record.receiptIds.length > 0) {
        fail(`PR #${number} stale finding lineage recovery receipt records delivery receipts`);
    }
}

export function assertRecoverableDeliveryLockReceipt(
    primaryRoot: string,
    number: number,
    expectedHead: string,
    ownerOid: string
): StaleLineageRecovery {
    const normalizedOwnerOid = ownerOid.toLowerCase();
    if (!OID_PATTERN.test(normalizedOwnerOid)) {
        fail(`PR #${number} stale finding lineage recovery owner OID is malformed`);
    }
    const raw = readDeliveryRecoveryReceipt(primaryRoot, number, normalizedOwnerOid);
    if (raw === undefined) {
        fail(
            `PR #${number} stale finding lineage recovery requires a recorded deliver --recover-lock receipt for owner ${normalizedOwnerOid}`
        );
    }
    const record = assertRecoveryReceiptShape(raw, number);
    assertRecoveryReceiptBinding(record, number, expectedHead, normalizedOwnerOid);
    return { recoveredOwnerOid: normalizedOwnerOid };
}

export function resolveStaleLineageRecovery(
    primaryRoot: string,
    number: number,
    expectedHead: string,
    ownerOid: string | undefined
): { recovery: StaleLineageRecovery; assertCurrent: () => void } | undefined {
    if (ownerOid === undefined) {
        return undefined;
    }
    const recovery = assertRecoverableDeliveryLockReceipt(primaryRoot, number, expectedHead, ownerOid);
    return {
        recovery,
        assertCurrent: () => {
            assertRecoverableDeliveryLockReceipt(primaryRoot, number, expectedHead, ownerOid);
        },
    };
}

export function matchesExactComment(candidate: IssueComment, expected: IssueComment): boolean {
    return (
        candidate.id === expected.id &&
        candidate.fullDatabaseId === expected.fullDatabaseId &&
        candidate.body === expected.body &&
        isAuthorBotActor(candidate.authorNodeId, candidate.authorType)
    );
}

export function partitionExpectedStaleComments(
    comments: IssueComment[],
    expectedStale: readonly IssueComment[]
): { remaining: IssueComment[]; missing: IssueComment[] } {
    const missing = expectedStale.filter((expected) => !comments.some((c) => matchesExactComment(c, expected)));
    const remaining = comments.filter((candidate) => !expectedStale.some((e) => matchesExactComment(candidate, e)));
    return { remaining, missing };
}

function parseStaleLineageComment(
    comment: IssueComment,
    oldNumber: number,
    replacementNumber: number,
    expectedFindingIds: readonly string[]
): IssueComment {
    let parsed: FindingLineage | undefined;
    try {
        parsed = parseFindingLineage(comment.body);
    } catch {
        fail('owned supersession marker is not an exact author-bot receipt');
    }
    if (
        parsed === undefined ||
        comment.body !== renderFindingLineage(parsed) ||
        parsed.oldPr !== oldNumber ||
        parsed.replacementPr !== replacementNumber
    ) {
        fail('owned supersession marker is not an exact author-bot receipt');
    }
    const staleFindingIds = sortedUniqueFindingIds(parsed.entries.map((entry) => entry.findingId));
    if (isDeepStrictEqual(staleFindingIds, expectedFindingIds)) {
        fail(`PR #${oldNumber} existing finding lineage marker still covers the current finding set`);
    }
    return comment;
}

export function validatedRecoverableStaleLineageComments(
    comments: IssueComment[],
    oldNumber: number,
    replacementNumber: number,
    markers: readonly { body: string }[],
    coveredFindings: readonly LineageFinding[]
): IssueComment[] {
    const bodies = new Set(markers.map((marker) => marker.body));
    const receiptBody = markers[0]!.body;
    const expectedFindingIds = sortedUniqueFindingIds(coveredFindings.map((finding) => finding.findingId));
    const owned = comments.filter((comment) => isAuthorBotNodeId(comment.authorNodeId));
    let hasReceipt = false;
    const staleComments: IssueComment[] = [];

    for (const comment of owned) {
        if (!isDecimalId(comment.fullDatabaseId) || !isAuthorBotActor(comment.authorNodeId, comment.authorType)) {
            fail('owned supersession marker is not an exact author-bot receipt');
        }
        if (bodies.has(comment.body)) {
            if (comment.body === receiptBody) {
                hasReceipt = true;
            }
            continue;
        }
        staleComments.push(parseStaleLineageComment(comment, oldNumber, replacementNumber, expectedFindingIds));
    }

    if (!hasReceipt) {
        fail(
            `PR #${oldNumber} stale finding lineage recovery requires an existing exact supersession receipt for PR #${replacementNumber}`
        );
    }
    if (staleComments.length === 0) {
        fail(`PR #${oldNumber} has no stale finding lineage marker to recover`);
    }
    return staleComments.sort(compareComments);
}

export function assertStaleCommentsDeleted(
    comments: IssueComment[],
    expectedStale: readonly IssueComment[],
    number: number
): void {
    const staleIds = new Set(expectedStale.map((stale) => stale.id));
    const stillPresent = comments.filter((comment) => staleIds.has(comment.id));
    if (stillPresent.length > 0) {
        fail(
            `PR #${number} stale finding lineage marker(s) remained after cleanup: ${stillPresent.map((c) => c.id).join(', ')}`
        );
    }
}

export type StaleRecoveryChecks<PR> = {
    expectedStale: readonly IssueComment[];
    beforeStaleDelete: (afterMarkers: PR) => void;
};

export function cleanupStaleLineage<PR extends { comments: IssueComment[] }>(
    number: number,
    afterMarkers: PR,
    stale: StaleRecoveryChecks<PR>,
    hooks: {
        validateRemaining: (remaining: IssueComment[]) => void;
        markAttempted: () => void;
        assertLocalProof?: () => void;
        deleteComment: (id: string) => void;
        reinspect: () => PR;
    }
): PR {
    const { remaining, missing } = partitionExpectedStaleComments(afterMarkers.comments, stale.expectedStale);
    if (missing.length > 0) {
        fail(`PR #${number} stale finding lineage marker ${missing[0]!.id} changed before cleanup; compensating`);
    }
    hooks.validateRemaining(remaining);
    stale.beforeStaleDelete(afterMarkers);
    let marked = false;
    for (const comment of stale.expectedStale) {
        hooks.assertLocalProof?.();
        if (!marked) {
            hooks.markAttempted();
            marked = true;
        }
        hooks.deleteComment(comment.id);
    }
    const afterCleanup = hooks.reinspect();
    assertStaleCommentsDeleted(afterCleanup.comments, stale.expectedStale, number);
    return afterCleanup;
}

export function staleRecoveryCompensationNote(closeAttempted: boolean, staleDeletionAttempted: boolean): string | null {
    if (closeAttempted) {
        return 'pull-request closure was attempted; preserving supersession markers as durable evidence';
    }
    if (staleDeletionAttempted) {
        return 'stale finding lineage cleanup was attempted; preserving supersession markers as durable evidence';
    }
    return null;
}
