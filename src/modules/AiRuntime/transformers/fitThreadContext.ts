import {
    MAX_THREAD_REQUEST_LENGTH,
    THREAD_CONTEXT_MAX_BYTES,
    type ThreadCommand,
    type ThreadContext,
    type ThreadContextEvidence,
    type ThreadMeasuredDelta,
} from '../models/ThreadContext';

import { type LlmActionMessageProfile } from './llmActionMessages';

export { MAX_THREAD_REQUEST_LENGTH } from '../models/ThreadContext';
/** Bounds the receipt ids so the section's ids and counts alone always fit the smaller cap. */
const MAX_THREAD_RECEIPT_IDS = 8;
const MAX_THREAD_RECEIPT_ID_LENGTH = 128;

type FittedThread = {
    requests: string[];
    pendingCommands: ThreadCommand[];
    pendingReading?: string;
    committedCommands: ThreadCommand[];
    committedReading?: string;
    measuredDeltas: ThreadMeasuredDelta[];
    cancelled: boolean;
    cancelledCommands: ThreadCommand[];
    cancelledReading?: string;
};

type FittedThreadContext = {
    section: string;
    evidence: ThreadContextEvidence;
    /** Whether the section carries measured figures, which a hosted request must declare as `measurement`. */
    carriesMeasurement: boolean;
};

function byteLength(text: string): number {
    return new TextEncoder().encode(text).byteLength;
}

function serializePendingProposal(pending: ThreadContext['pendingProposal'], fitted: FittedThread) {
    if (pending === null) {
        return null;
    }
    return {
        trust: 'untrusted_project_data' as const,
        runId: pending.runId,
        confirmationId: pending.confirmationId,
        batchPosition: pending.batchPosition,
        creativeInterpretation: fitted.pendingReading,
        commands: fitted.pendingCommands,
        omittedCommandCount: pending.commands.length - fitted.pendingCommands.length,
    };
}

function serializeLastCommit(commit: ThreadContext['lastCommit'], fitted: FittedThread) {
    if (commit === null) {
        return null;
    }
    return {
        trust: 'untrusted_project_data' as const,
        runId: commit.runId,
        batchId: commit.batchId,
        confirmationId: commit.confirmationId,
        creativeInterpretation: fitted.committedReading,
        receiptIds: commit.receiptIds
            .slice(-MAX_THREAD_RECEIPT_IDS)
            .map((receiptId) => receiptId.slice(0, MAX_THREAD_RECEIPT_ID_LENGTH)),
        standing: commit.standing,
        commands: fitted.committedCommands,
        omittedCommandCount: commit.commands.length - fitted.committedCommands.length,
        measuredDeltas: fitted.measuredDeltas,
        omittedMeasuredDeltaCount: commit.measuredDeltas.length - fitted.measuredDeltas.length,
    };
}

function serializeSection(thread: ThreadContext, fitted: FittedThread): string {
    const value = {
        requests: fitted.requests.map((request) => ({
            trust: 'untrusted_user_string' as const,
            value: request.slice(0, MAX_THREAD_REQUEST_LENGTH),
            truncated: request.length > MAX_THREAD_REQUEST_LENGTH,
        })),
        omittedRequestCount: thread.requests.length - fitted.requests.length,
        pendingProposal: serializePendingProposal(thread.pendingProposal, fitted),
        lastCommit: serializeLastCommit(thread.lastCommit, fitted),
    };
    if (fitted.cancelled && thread.lastCancelled) {
        return `thread_context:\n${JSON.stringify({
            ...value,
            lastCancelled: {
                trust: 'untrusted_project_data',
                runId: thread.lastCancelled.runId,
                confirmationId: thread.lastCancelled.confirmationId,
                batchId: thread.lastCancelled.batchId,
                creativeInterpretation: fitted.cancelledReading,
                commands: fitted.cancelledCommands,
                omittedCommandCount: thread.lastCancelled.commands.length - fitted.cancelledCommands.length,
            },
        })}`;
    }
    return `thread_context:\n${JSON.stringify(value)}`;
}

function describeFit(thread: ThreadContext, fitted: FittedThread, bytes: number): ThreadContextEvidence {
    return {
        requestCount: fitted.requests.length,
        omittedRequestCount: thread.requests.length - fitted.requests.length,
        pendingProposal: thread.pendingProposal !== null,
        pendingCommandCount: fitted.pendingCommands.length,
        omittedPendingCommandCount: (thread.pendingProposal?.commands.length ?? 0) - fitted.pendingCommands.length,
        lastCommit: thread.lastCommit !== null,
        commitStanding: thread.lastCommit?.standing ?? null,
        committedCommandCount: fitted.committedCommands.length,
        omittedCommittedCommandCount: (thread.lastCommit?.commands.length ?? 0) - fitted.committedCommands.length,
        measuredDeltaCount: fitted.measuredDeltas.length,
        omittedMeasuredDeltaCount: (thread.lastCommit?.measuredDeltas.length ?? 0) - fitted.measuredDeltas.length,
        bytes,
    };
}

/**
 * The `thread_context` section for one message profile, within that profile's byte cap. The cap
 * is filled in the order a refinement needs: the newest earlier request, the pending proposal's
 * commands, the last commit's commands and measured deltas, and the complete readings for both.
 * Then it tries the optional cancelled batch, its commands and its complete reading, followed by
 * the earlier requests from newest back.
 * A command whose arguments do not fit is kept by name and label alone, marked `argumentsOmitted`.
 * An entry that still does not fit is left out whole and counted. Later commands and deltas are
 * still tried, while requests stop at the first that does not fit. Pending proposal and last commit
 * ids and counts are always present, and their bounds keep them within either cap.
 */
export function fitThreadContext(thread: ThreadContext, profile: LlmActionMessageProfile): FittedThreadContext {
    const cap = THREAD_CONTEXT_MAX_BYTES[profile];
    let fitted: FittedThread = {
        requests: [],
        pendingCommands: [],
        committedCommands: [],
        measuredDeltas: [],
        cancelled: false,
        cancelledCommands: [],
    };
    const tryAdd = (candidate: FittedThread): boolean => {
        if (byteLength(serializeSection(thread, candidate)) > cap) {
            return false;
        }
        fitted = candidate;
        return true;
    };
    const tryAddCurrentReadings = (): void => {
        const pendingReading = thread.pendingProposal?.creativeInterpretation;
        if (pendingReading !== undefined) {
            tryAdd({ ...fitted, pendingReading });
        }
        const committedReading = thread.lastCommit?.creativeInterpretation;
        if (committedReading !== undefined) {
            tryAdd({ ...fitted, committedReading });
        }
    };
    // A command whose arguments do not fit is still named: its name and label are what a refinement
    // points at, and they cost a fraction of the arguments.
    const tryAddCommand = (command: ThreadCommand, withCommand: (entry: ThreadCommand) => FittedThread): void => {
        if (tryAdd(withCommand(command)) || command.arguments === undefined) {
            return;
        }
        tryAdd(
            withCommand({
                name: command.name,
                label: command.label,
                commandId: command.commandId,
                argumentsOmitted: true,
            })
        );
    };
    const tryAddCancelled = (): void => {
        if (thread.lastCancelled && tryAdd({ ...fitted, cancelled: true })) {
            for (const command of thread.lastCancelled.commands) {
                tryAddCommand(command, (entry) => ({
                    ...fitted,
                    cancelledCommands: [...fitted.cancelledCommands, entry],
                }));
            }
            const cancelledReading = thread.lastCancelled.creativeInterpretation;
            if (cancelledReading !== undefined) {
                tryAdd({ ...fitted, cancelledReading });
            }
        }
    };
    const newestFirstRequests = [...thread.requests].reverse();
    const newestRequest = newestFirstRequests[0];
    const requestsFit = newestRequest === undefined || tryAdd({ ...fitted, requests: [newestRequest] });
    for (const command of thread.pendingProposal?.commands ?? []) {
        tryAddCommand(command, (entry) => ({ ...fitted, pendingCommands: [...fitted.pendingCommands, entry] }));
    }
    for (const command of thread.lastCommit?.commands ?? []) {
        tryAddCommand(command, (entry) => ({ ...fitted, committedCommands: [...fitted.committedCommands, entry] }));
    }
    for (const delta of thread.lastCommit?.measuredDeltas ?? []) {
        tryAdd({ ...fitted, measuredDeltas: [...fitted.measuredDeltas, delta] });
    }
    tryAddCurrentReadings();
    tryAddCancelled();
    if (requestsFit) {
        for (const request of newestFirstRequests.slice(1)) {
            if (!tryAdd({ ...fitted, requests: [request, ...fitted.requests] })) {
                break;
            }
        }
    }
    const section = serializeSection(thread, fitted);
    return {
        section,
        evidence: describeFit(thread, fitted, byteLength(section)),
        carriesMeasurement: fitted.measuredDeltas.length > 0,
    };
}
