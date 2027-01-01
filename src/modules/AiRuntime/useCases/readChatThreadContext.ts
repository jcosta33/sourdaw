import { settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';

import { readPublicCreativeInterpretation } from '../models/CreativeInterpretation';
import { MAX_THREAD_REQUEST_LENGTH, type ThreadContext } from '../models/ThreadContext';
import { creativeThreadSessionMirror } from '../repositories/creativeThreadSessionMirror';
import { agentRunStore } from '../stores/agentRunStore';
import { type CreativeThreadOutcome } from '../stores/creativeThreadSessionMirror';
import {
    buildThreadContext,
    readThreadCommitStanding,
    type ThreadContextSources,
} from '../transformers/buildThreadContext';

import { readChatThreadContextSources } from './readChatThreadContextSources';
import { readCreativeThreadSessionForProject } from './readCreativeThreadSessionForProject';

type RestoredOutcome =
    | { kind: 'committed'; entry: NonNullable<ThreadContext['lastCommit']>; request: string }
    | { kind: 'cancelled'; entry: NonNullable<ThreadContext['lastCancelled']>; request: string };

function canFillMissingOutcome(
    outcome: CreativeThreadOutcome,
    live: ThreadContext | null,
    confirmations: ThreadContextSources['confirmations']
): boolean {
    const liveOutcome = outcome.receiptId === null ? live?.lastCancelled : live?.lastCommit;
    return !liveOutcome && !confirmations.some(({ id }) => id === outcome.confirmationId);
}

function readScopedOutcomes(
    live: ThreadContext | null,
    confirmations: ThreadContextSources['confirmations']
): CreativeThreadOutcome[] {
    const saved = creativeThreadSessionMirror.read();
    if (saved === null) {
        return [];
    }
    const candidates = saved.outcomes.filter((outcome) => canFillMissingOutcome(outcome, live, confirmations));
    if (candidates.length === 0) {
        return [];
    }
    try {
        settlePendingProjectWritesAndCaptureRevision();
        return readCreativeThreadSessionForProject({ ...saved, outcomes: candidates })?.outcomes ?? [];
    } catch {
        return [];
    }
}

function readOutcomeRun(outcome: CreativeThreadOutcome) {
    const run = agentRunStore.value?.runs.find(({ runId }) => runId === outcome.runId);
    if (run === undefined || run.request.slice(0, MAX_THREAD_REQUEST_LENGTH) !== outcome.request) {
        return null;
    }
    const interpretation = readPublicCreativeInterpretation(run.plan?.applicationToolReceipts ?? [], [
        outcome.creativeAuthorityId,
    ]);
    return interpretation === outcome.creativeInterpretation ? run : null;
}

function projectRestoredOutcome(outcome: CreativeThreadOutcome, sources: ThreadContextSources): RestoredOutcome | null {
    const run = readOutcomeRun(outcome);
    if (run === null) {
        return null;
    }
    const { runId, batchId, confirmationId, receiptId, creativeInterpretation, commands, request } = outcome;
    const batch = run.batches.find((candidate) => candidate.batchId === batchId);
    const receipt = run.receipts.find((candidate) => candidate.workId === batchId);
    const entry = { runId, batchId, confirmationId, creativeInterpretation, commands };
    if (receiptId === null) {
        return batch?.status === 'cancelled' && receipt === undefined ? { kind: 'cancelled', entry, request } : null;
    }
    if (
        batch?.status !== 'committed' ||
        batch.receiptIdentity !== receiptId ||
        receipt?.receiptIdentity !== receiptId
    ) {
        return null;
    }
    return {
        kind: 'committed',
        entry: {
            ...entry,
            receiptIds: [receiptId],
            standing: readThreadCommitStanding(receipt, sources),
            restoredFromSession: true,
            measuredDeltas: [],
        },
        request,
    };
}

function mergeRestoredOutcomes(live: ThreadContext | null, restored: readonly RestoredOutcome[]): ThreadContext | null {
    const newest = restored.at(-1);
    if (newest === undefined) {
        return live;
    }
    const { answers: _answers, ...previous } = live ?? { requests: [], pendingProposal: null, lastCommit: null };
    const cancelled = restored.find((outcome) => outcome.kind === 'cancelled');
    const committed = restored.find((outcome) => outcome.kind === 'committed');
    const context: ThreadContext = {
        ...previous,
        requests: [newest.request, ...previous.requests],
        lastCommit: committed?.entry ?? previous.lastCommit,
    };
    if (cancelled !== undefined) {
        context.lastCancelled = cancelled.entry;
    }
    return context;
}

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
    const restored = readScopedOutcomes(live, sources.confirmations)
        .map((outcome) => projectRestoredOutcome(outcome, sources))
        .filter((outcome) => outcome !== null);
    return mergeRestoredOutcomes(live, restored);
}
