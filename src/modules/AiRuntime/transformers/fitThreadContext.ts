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
    answers: Array<string | undefined>;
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
    /**
     * Whether the section can carry measured figures, which a hosted request must declare as
     * `measurement`. An included earlier answer may quote figures the application measured, and
     * answer prose is never parsed to decide that, so every included answer declares it too.
     */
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

function serializeThreadAnswer(answer: string) {
    return {
        trust: 'untrusted_provider_output' as const,
        value: answer.slice(0, MAX_THREAD_REQUEST_LENGTH),
        truncated: answer.length > MAX_THREAD_REQUEST_LENGTH,
    };
}

function serializeThreadRequest(request: string, answer: string | undefined) {
    const entry: {
        trust: 'untrusted_user_string';
        value: string;
        truncated: boolean;
        answer?: ReturnType<typeof serializeThreadAnswer>;
    } = {
        trust: 'untrusted_user_string',
        value: request.slice(0, MAX_THREAD_REQUEST_LENGTH),
        truncated: request.length > MAX_THREAD_REQUEST_LENGTH,
    };
    if (answer !== undefined) {
        entry.answer = serializeThreadAnswer(answer);
    }
    return entry;
}

function serializeSection(thread: ThreadContext, fitted: FittedThread): string {
    const value = {
        requests: fitted.requests.map((request, index) => serializeThreadRequest(request, fitted.answers[index])),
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

function addThreadRequest(
    thread: ThreadContext,
    index: number,
    fitted: FittedThread,
    includeAnswer: boolean
): FittedThread {
    const request = thread.requests[index];
    if (request === undefined) {
        throw new Error('Thread request index is out of range.');
    }
    return {
        ...fitted,
        requests: [request, ...fitted.requests],
        answers: [includeAnswer ? thread.answers?.[index] : undefined, ...fitted.answers],
    };
}

type ThreadRequestFit = 'full' | 'question-only' | 'none';

type ThreadRequestAttempt = {
    status: ThreadRequestFit;
    fitted: FittedThread;
};

function tryAddThreadRequest(
    thread: ThreadContext,
    index: number,
    fitted: FittedThread,
    tryAdd: (candidate: FittedThread) => boolean
): ThreadRequestAttempt {
    const withAnswer = addThreadRequest(thread, index, fitted, true);
    if (tryAdd(withAnswer)) {
        return { status: 'full', fitted: withAnswer };
    }
    if (thread.answers?.[index] === undefined) {
        return { status: 'none', fitted };
    }
    const withoutAnswer = addThreadRequest(thread, index, fitted, false);
    return tryAdd(withoutAnswer) ? { status: 'question-only', fitted: withoutAnswer } : { status: 'none', fitted };
}

function tryAddNewestThreadRequest(
    thread: ThreadContext,
    fitted: FittedThread,
    tryAdd: (candidate: FittedThread) => boolean
): ThreadRequestAttempt {
    const index = thread.requests.length - 1;
    if (index < 0) {
        return { status: 'full', fitted };
    }
    return tryAddThreadRequest(thread, index, fitted, tryAdd);
}

function tryAddOlderThreadRequests(
    thread: ThreadContext,
    newestStatus: ThreadRequestFit,
    fitted: FittedThread,
    tryAdd: (candidate: FittedThread) => boolean
): void {
    if (newestStatus !== 'full') {
        return;
    }
    let current = fitted;
    for (let index = thread.requests.length - 2; index >= 0; index--) {
        const attempt = tryAddThreadRequest(thread, index, current, tryAdd);
        if (attempt.status !== 'full') {
            break;
        }
        current = attempt.fitted;
    }
}

/**
 * The `thread_context` section for one message profile, within that profile's byte cap. The cap
 * is filled in the order a refinement needs: the newest earlier request (with its answer, when the
 * thread is a question-and-answer thread), the pending proposal's commands, the last commit's
 * commands and measured deltas, and the complete readings for both. Then it tries the optional
 * cancelled batch, its commands and its complete reading, followed by the earlier requests from
 * newest back, each with its answer.
 * A command whose arguments do not fit is kept by name and label alone, marked `argumentsOmitted`.
 * An entry that still does not fit is left out whole and counted. Later commands and deltas are
 * still tried, while requests stop at the first that does not fit. A request whose answer does not
 * fit is kept alone, and no older request is tried after it. Pending proposal and last commit ids
 * and counts are always present, and their bounds keep them within either cap.
 */
export function fitThreadContext(thread: ThreadContext, profile: LlmActionMessageProfile): FittedThreadContext {
    const cap = THREAD_CONTEXT_MAX_BYTES[profile];
    let fitted: FittedThread = {
        requests: [],
        answers: [],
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
        const { name, label, commandId } = command;
        tryAdd(withCommand({ name, label, commandId, argumentsOmitted: true }));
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
    const newestAdded = tryAddNewestThreadRequest(thread, fitted, tryAdd).status;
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
    tryAddOlderThreadRequests(thread, newestAdded, fitted, tryAdd);
    const section = serializeSection(thread, fitted);
    return {
        section,
        evidence: describeFit(thread, fitted, byteLength(section)),
        carriesMeasurement: fitted.measuredDeltas.length > 0 || fitted.answers.some((answer) => answer !== undefined),
    };
}
