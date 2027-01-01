import { THREAD_COMMIT_STANDINGS } from '../../models/ThreadContext';

import { isRecord, readNonNegativeInteger } from './readPrimitives';

import type { AgentContextEvidence } from '../../models/AgentContext';
import type { ThreadCommitStanding, ThreadContextEvidence } from '../../models/ThreadContext';
import type { UnknownRecord } from './readPrimitives';

export function isThreadCommitStanding(value: unknown): value is ThreadCommitStanding {
    return typeof value === 'string' && (THREAD_COMMIT_STANDINGS as readonly string[]).includes(value);
}

/** A recorded standing, `null` for a thread with no commit, or `undefined` when the value is neither. */
export function readCommitStanding(value: unknown): ThreadCommitStanding | null | undefined {
    if (value === null) {
        return null;
    }
    return isThreadCommitStanding(value) ? value : undefined;
}

function readThreadContextEvidenceCounts(value: UnknownRecord): {
    requestCount: number;
    omittedRequestCount: number;
    pendingCommandCount: number;
    omittedPendingCommandCount: number;
    committedCommandCount: number;
    omittedCommittedCommandCount: number;
    measuredDeltaCount: number;
    omittedMeasuredDeltaCount: number;
    bytes: number;
} | null {
    const requestCount = readNonNegativeInteger(value.requestCount);
    const omittedRequestCount = readNonNegativeInteger(value.omittedRequestCount);
    const pendingCommandCount = readNonNegativeInteger(value.pendingCommandCount);
    const omittedPendingCommandCount = readNonNegativeInteger(value.omittedPendingCommandCount);
    const committedCommandCount = readNonNegativeInteger(value.committedCommandCount);
    const omittedCommittedCommandCount = readNonNegativeInteger(value.omittedCommittedCommandCount);
    const measuredDeltaCount = readNonNegativeInteger(value.measuredDeltaCount);
    const omittedMeasuredDeltaCount = readNonNegativeInteger(value.omittedMeasuredDeltaCount);
    const bytes = readNonNegativeInteger(value.bytes);
    if (requestCount === null) {
        return null;
    }
    if (omittedRequestCount === null) {
        return null;
    }
    if (pendingCommandCount === null) {
        return null;
    }
    if (omittedPendingCommandCount === null) {
        return null;
    }
    if (committedCommandCount === null) {
        return null;
    }
    if (omittedCommittedCommandCount === null) {
        return null;
    }
    if (measuredDeltaCount === null) {
        return null;
    }
    if (omittedMeasuredDeltaCount === null) {
        return null;
    }
    if (bytes === null) {
        return null;
    }
    return {
        requestCount,
        omittedRequestCount,
        pendingCommandCount,
        omittedPendingCommandCount,
        committedCommandCount,
        omittedCommittedCommandCount,
        measuredDeltaCount,
        omittedMeasuredDeltaCount,
        bytes,
    };
}

export function readThreadContextEvidence(value: unknown): ThreadContextEvidence | null {
    if (!isRecord(value)) {
        return null;
    }
    if (typeof value.pendingProposal !== 'boolean') {
        return null;
    }
    if (typeof value.lastCommit !== 'boolean') {
        return null;
    }
    const commitStanding = readCommitStanding(value.commitStanding);
    if (commitStanding === undefined) {
        return null;
    }
    const counts = readThreadContextEvidenceCounts(value);
    if (counts === null) {
        return null;
    }
    return {
        requestCount: counts.requestCount,
        omittedRequestCount: counts.omittedRequestCount,
        pendingProposal: value.pendingProposal,
        pendingCommandCount: counts.pendingCommandCount,
        omittedPendingCommandCount: counts.omittedPendingCommandCount,
        lastCommit: value.lastCommit,
        commitStanding,
        committedCommandCount: counts.committedCommandCount,
        omittedCommittedCommandCount: counts.omittedCommittedCommandCount,
        measuredDeltaCount: counts.measuredDeltaCount,
        omittedMeasuredDeltaCount: counts.omittedMeasuredDeltaCount,
        bytes: counts.bytes,
    };
}

/** A thread record is optional; when present, both profiles' records must read, or the evidence is refused whole. */
export function readIncludedThreadEvidence(value: unknown): AgentContextEvidence['included']['thread'] | null {
    if (value === undefined) {
        return undefined;
    }
    if (!isRecord(value)) {
        return null;
    }
    const hosted = readThreadContextEvidence(value.hosted);
    const local = readThreadContextEvidence(value.local);
    return hosted === null || local === null ? null : { hosted, local };
}
