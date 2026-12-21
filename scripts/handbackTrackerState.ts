import {
    currentEpochClaimComments,
    parseClaimComment,
    readSettledTimeline,
    type Gh,
    type TimelineEntry,
} from './claimTrackerIssue.ts';
import { ORCHESTRATOR_USER_NODE_ID } from './githubAppIdentity.ts';
import { readIssueNativeState } from './issueStatus.ts';
import { fail } from './prContract.ts';

import type { HandbackClaim, HandbackRequest, HandbackState } from './trackerIssueHandback.ts';

function eventId(value: unknown): string {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        return fail('handback timeline has invalid event ID');
    }
    return String(value);
}

function validateClaimTime(entry: TimelineEntry, released: boolean): void {
    if (!released) {
        if (
            typeof entry.created_at !== 'string' ||
            entry.updated_at !== entry.created_at ||
            !Number.isFinite(Date.parse(entry.created_at))
        ) {
            fail('handback claim was edited or has invalid time');
        }
        return;
    }
    if (
        typeof entry.created_at !== 'string' ||
        typeof entry.updated_at !== 'string' ||
        !Number.isFinite(Date.parse(entry.created_at)) ||
        !Number.isFinite(Date.parse(entry.updated_at)) ||
        Date.parse(entry.updated_at) < Date.parse(entry.created_at)
    ) {
        fail('handback claim has invalid time');
    }
}

function validateClaimEntry(entry: TimelineEntry, claimIds: Set<string>): void {
    if (entry.user?.node_id !== ORCHESTRATOR_USER_NODE_ID || typeof entry.body !== 'string') {
        return;
    }
    const parsed = parseClaimComment(entry.body);
    if (parsed === undefined) {
        return;
    }
    const id = eventId(entry.id);
    if (claimIds.has(id)) {
        fail('handback timeline has duplicate event ID');
    }
    claimIds.add(id);
    validateClaimTime(entry, parsed.released);
}

function validateLifecycleEntry(entry: TimelineEntry, lifecycleIds: Set<string>): void {
    if (entry.event === 'labeled' || entry.event === 'unlabeled') {
        const label = entry.label?.name;
        if (typeof label !== 'string' || label.length === 0) {
            fail('handback state returned malformed data');
        }
        if (!label.startsWith('status:')) {
            return;
        }
    }
    const id = eventId(entry.id);
    if (lifecycleIds.has(id)) {
        fail('handback timeline has duplicate event ID');
    }
    lifecycleIds.add(id);
    if (typeof entry.actor?.node_id !== 'string' || entry.actor.node_id.length === 0) {
        fail('handback state returned malformed data');
    }
}

function validateTimeline(entries: TimelineEntry[]): void {
    const lifecycleIds = new Set<string>();
    const claimIds = new Set<string>();
    for (const entry of entries) {
        if (entry.event === 'commented') {
            validateClaimEntry(entry, claimIds);
            continue;
        }
        if (
            entry.event === 'labeled' ||
            entry.event === 'unlabeled' ||
            entry.event === 'closed' ||
            entry.event === 'reopened'
        ) {
            validateLifecycleEntry(entry, lifecycleIds);
        }
    }
}

function currentEpochClaims(entries: TimelineEntry[]): HandbackClaim[] {
    return currentEpochClaimComments(entries).map((comment) => {
        const entry = entries.find(
            (candidate) => candidate.event === 'commented' && candidate.id === comment.commentId
        );
        if (entry === undefined || typeof entry.created_at !== 'string') {
            return fail('handback claim has invalid time');
        }
        return {
            commentId: comment.commentId,
            token: comment.token,
            version: comment.version,
            released: comment.released,
            createdAt: entry.created_at,
        };
    });
}

/** Read the issue's native status, labels and current-epoch operator claim comments. */
export function readHandbackState(request: HandbackRequest, gh: Gh): HandbackState {
    const native = readIssueNativeState(request.issue, gh);
    const entries = readSettledTimeline(request.issue, gh);
    validateTimeline(entries);
    return { open: native.state === 'OPEN', native, claims: currentEpochClaims(entries) };
}
