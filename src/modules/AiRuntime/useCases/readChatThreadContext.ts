import { settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';

import { readPublicCreativeInterpretation } from '../models/CreativeInterpretation';
import { MAX_THREAD_REQUEST_LENGTH, type ThreadContext } from '../models/ThreadContext';
import { agentRunStore } from '../stores/agentRunStore';
import { type CreativeThreadOutcome, readCreativeThreadSession } from '../stores/creativeThreadSessionMirror';
import { buildThreadContext, readThreadCommitStanding } from '../transformers/buildThreadContext';

import { readChatThreadContextSources } from './readChatThreadContextSources';
import { readCreativeThreadSessionForProject } from './readCreativeThreadSessionForProject';

/**
 * The chat thread's state before the next request joins it. Only live chat can report a pending
 * proposal. A same-tab reload may recover public, historical evidence against the restored project.
 */
export function readChatThreadContext(): ThreadContext | null {
    const sources = readChatThreadContextSources();
    const live = buildThreadContext(sources);
    if (live?.lastCommit && live.lastCancelled) {
        return live;
    }

    const saved = readCreativeThreadSession();
    if (
        saved === null ||
        !saved.outcomes.some(
            ({ receiptId, confirmationId }) =>
                (receiptId === null ? !live?.lastCancelled : !live?.lastCommit) &&
                !sources.confirmations.some(({ id }) => id === confirmationId)
        )
    ) {
        return live;
    }
    let outcomes: CreativeThreadOutcome[];
    try {
        settlePendingProjectWritesAndCaptureRevision();
        outcomes = readCreativeThreadSessionForProject(saved)?.outcomes ?? [];
    } catch {
        return live;
    }

    let lastCommit = live?.lastCommit ?? null;
    let lastCancelled = live?.lastCancelled;
    let newestRequest: string | undefined;
    for (const outcome of outcomes) {
        const {
            runId,
            batchId,
            confirmationId,
            receiptId,
            creativeAuthorityId,
            creativeInterpretation,
            commands,
            request,
        } = outcome;
        if (sources.confirmations.some(({ id }) => id === confirmationId)) {
            continue;
        }
        const run = agentRunStore.value?.runs.find((candidate) => candidate.runId === runId);
        if (
            run === undefined ||
            run.request.slice(0, MAX_THREAD_REQUEST_LENGTH) !== request ||
            readPublicCreativeInterpretation(run.plan?.applicationToolReceipts ?? [], [creativeAuthorityId]) !==
                creativeInterpretation
        ) {
            continue;
        }
        const batch = run.batches.find((candidate) => candidate.batchId === batchId);
        const receipt = run.receipts.find((candidate) => candidate.workId === batchId);
        if (receiptId === null && !lastCancelled && batch?.status === 'cancelled' && receipt === undefined) {
            lastCancelled = { runId, batchId, confirmationId, creativeInterpretation, commands };
            newestRequest = request;
        } else if (
            receiptId !== null &&
            lastCommit === null &&
            batch?.status === 'committed' &&
            batch.receiptIdentity === receiptId &&
            receipt?.receiptIdentity === receiptId
        ) {
            lastCommit = {
                runId,
                batchId,
                confirmationId,
                creativeInterpretation,
                commands,
                receiptIds: [receiptId],
                standing: readThreadCommitStanding(receipt, sources),
                restoredFromSession: true,
                measuredDeltas: [],
            };
            newestRequest = request;
        }
    }
    if (newestRequest === undefined) {
        return live;
    }
    return {
        requests: [newestRequest, ...(live?.requests ?? [])],
        pendingProposal: live?.pendingProposal ?? null,
        lastCommit,
        ...(lastCancelled ? { lastCancelled } : {}),
    };
}
