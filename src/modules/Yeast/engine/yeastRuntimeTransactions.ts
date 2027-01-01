import { workerHoldsProcessorsOf, type ProjectionRecord } from './yeastRuntimeProjection';

import type { MidiEvent } from '../models/MidiEvent';
import type {
    BrowserPlayStartup,
    ProcessYeastRuntimeTransactionInput,
    YeastRuntimeSession,
} from './yeastRuntimeSession';
import type { YeastWorkerResult } from './YeastWorkerClient';

export type QueuedTransaction = {
    input: ProcessYeastRuntimeTransactionInput;
    ticket: BrowserPlayStartup | undefined;
    preparedRaw: YeastWorkerResult | undefined;
    transactionGeneration: number;
    onlyWhileWorkerHolds: boolean;
    callTimeRecord: ProjectionRecord | null;
    rackId: string;
    routeId: string;
};

export type YeastTransactionAttemptResult = {
    events: MidiEvent[] | null;
    generationExpired: boolean;
};

export type YeastTransactionState = {
    input: ProcessYeastRuntimeTransactionInput;
    ticket: BrowserPlayStartup | undefined;
    onlyWhileWorkerHolds: boolean;
    rackId: string;
    routeId: string;
};

export type QueuedYeastAdmission = 'admitted' | 'generation-expired' | 'rejected';

export type YeastTransactionPlan = {
    state: YeastTransactionState;
    transactionGeneration: number;
    skippedColdAdmission: boolean;
};

function admitsYeastRoute(session: YeastRuntimeSession, state: QueuedTransaction): boolean {
    const { input, ticket, preparedRaw, onlyWhileWorkerHolds } = state;
    if (onlyWhileWorkerHolds && !workerHoldsProcessorsOf(session, input.projection)) {
        return false;
    }
    if (ticket && !preparedRaw && !session.node && !session.nodePromise) {
        return false;
    }
    return true;
}

function retireMatchingPreparedWorker(
    session: YeastRuntimeSession,
    preparedRaw: YeastWorkerResult | undefined,
    retirePreparedWorker: () => void
): void {
    if (preparedRaw && session.preparedWorker?.raw === preparedRaw) {
        retirePreparedWorker();
    }
}

export function classifyQueuedYeastAdmission(
    session: YeastRuntimeSession,
    state: QueuedTransaction,
    retirePreparedWorker: () => void
): QueuedYeastAdmission {
    const { input, ticket, preparedRaw, transactionGeneration } = state;
    if (session.preparedWorker && !session.preparedWorker.owner.isCurrent()) {
        retirePreparedWorker();
    }
    if (ticket && !ticket.isCurrent()) {
        retireMatchingPreparedWorker(session, preparedRaw, retirePreparedWorker);
        return 'rejected';
    }
    if (session.preparedWorker && session.preparedWorker.raw !== preparedRaw) {
        retireMatchingPreparedWorker(session, preparedRaw, retirePreparedWorker);
        return 'rejected';
    }
    if (session.context !== input.context) {
        retireMatchingPreparedWorker(session, preparedRaw, retirePreparedWorker);
        return 'rejected';
    }
    if (session.generation !== transactionGeneration) {
        retireMatchingPreparedWorker(session, preparedRaw, retirePreparedWorker);
        return 'generation-expired';
    }
    if (!admitsYeastRoute(session, state)) {
        return 'rejected';
    }
    return 'admitted';
}

export function redeemPreparedYeastWorker(
    session: YeastRuntimeSession,
    preparedRaw: YeastWorkerResult | undefined,
    retirePreparedWorker: () => void
): boolean {
    if (preparedRaw) {
        const stage = session.preparedWorker;
        if (!stage || stage.raw !== preparedRaw || !stage.owner.isCurrent()) {
            if (stage?.raw === preparedRaw) {
                retirePreparedWorker();
            }
            return false;
        }
        session.preparedWorker = null;
    }
    return true;
}

function shouldRetryYeastTransaction(
    session: YeastRuntimeSession,
    state: YeastTransactionState,
    result: YeastTransactionAttemptResult,
    skippedColdAdmission: boolean
): boolean {
    const { ticket, input } = state;
    if (!skippedColdAdmission || !result.generationExpired || !ticket) {
        return false;
    }
    return ticket.isCurrent() && session.context === input.context;
}

export async function runYeastTransactionAttempts(
    session: YeastRuntimeSession,
    plan: YeastTransactionPlan,
    attempt: (generation: number) => Promise<YeastTransactionAttemptResult>
): Promise<MidiEvent[] | null> {
    const first = await attempt(plan.transactionGeneration);
    if (!shouldRetryYeastTransaction(session, plan.state, first, plan.skippedColdAdmission)) {
        return first.events;
    }
    const retry = await attempt(session.generation);
    return retry.events;
}
