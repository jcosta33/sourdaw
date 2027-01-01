import { type AgentRunReceipt } from '../models/AgentRun';
import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { type ChatActionConfirmationStatus, type ChatMessage } from '../models/Chat';
import { readPublicCreativeInterpretation } from '../models/CreativeInterpretation';
import { type MeasuredPreview } from '../models/MeasuredPreview';
import {
    THREAD_CONTEXT_MAX_TURNS,
    type ThreadCommand,
    type ThreadCommitStanding,
    type ThreadContext,
    type ThreadMeasuredDelta,
} from '../models/ThreadContext';

import { isMidiNoteEditProposal } from './isMidiNoteEditProposal';

type ThreadConfirmation = {
    id: string;
    runId: string;
    assistantMessageId: string;
    status: ChatActionConfirmationStatus;
    supersededBy: string | null;
    /**
     * The id of the command batch the confirmation records, read from its envelope: the id that
     * batch's receipt work and revert group carry once it commits. Never the confirmation's own
     * group id, which a re-proposed subset keeps from the proposal it replaced.
     */
    batchId: string | null;
    creativeAuthorityIds?: readonly string[];
    pendingCreationRows?: ReadonlyArray<{ index: number; commandId: string }>;
    /** What each executed action changed: project state, or only the runtime (transport and the like). */
    executedActions: ReadonlyArray<{ executionKind: 'project' | 'runtime' }>;
    approvalSnapshot: {
        actions: ReadonlyArray<{ type: string; payload?: unknown }>;
        actionLabels: readonly string[];
        measuredPreview?: MeasuredPreview;
        commandBatch?: { authority: { projectId: string } };
        batchPosition?: { index: number; total: number };
    };
};

type ThreadRun = {
    runId: string;
    receipts: readonly AgentRunReceipt[];
    creativeAuthorityIds?: readonly string[];
    plan?: { applicationToolReceipts?: readonly ApplicationToolReceipt[] } | null;
};

type ThreadActionGroup = {
    groupId: string;
    reverted: boolean;
    actions: ReadonlyArray<{ actionType: string; label: string }>;
};

export type ThreadContextSources = {
    messages: readonly ChatMessage[];
    confirmations: readonly ThreadConfirmation[];
    runs: readonly ThreadRun[];
    actionGroups: readonly ThreadActionGroup[];
    /** The open project's identity; a proposal or commit of any other project is not this thread's state. */
    projectId: string;
    /** The revert groups whose entries the undo history holds applied, in `past`. */
    pastGroupIds: ReadonlySet<string>;
    /** The revert groups whose entries the undo history holds to redo, in `future`. */
    futureGroupIds: ReadonlySet<string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The thread's messages from the oldest of its last `THREAD_CONTEXT_MAX_TURNS` requests onward. */
export function readThreadWindow(messages: readonly ChatMessage[]): readonly ChatMessage[] {
    const requestIndexes = messages.flatMap((message, index) => (message.role === 'user' ? [index] : []));
    if (requestIndexes.length <= THREAD_CONTEXT_MAX_TURNS) {
        return messages;
    }
    return messages.slice(requestIndexes[requestIndexes.length - THREAD_CONTEXT_MAX_TURNS]);
}

/** A plain question-and-answer reply: no command, run, error, streaming state or confirmation. */
function isOrdinaryAnswer(message: ChatMessage, confirmations: readonly ThreadConfirmation[]): boolean {
    if (message.role !== 'assistant') {
        return false;
    }
    if (message.error !== undefined || message.isCommandAction === true || message.isStreaming === true) {
        return false;
    }
    if (
        message.agentRunId !== undefined ||
        message.stoppableRunId !== undefined ||
        message.pendingActionConfirmationId !== undefined ||
        message.pendingActionConfirmationStatus !== undefined ||
        message.pendingActionFollowUpStatus !== undefined
    ) {
        return false;
    }
    return !confirmations.some((confirmation) => confirmation.assistantMessageId === message.id);
}

/**
 * The ordinary assistant answer after each earlier request, aligned with the requests the window
 * carries. An answer belongs only to the user message before it; a command message starts no
 * answered turn, and a later ordinary reply replaces an earlier one in the same turn.
 */
function readQuestionAnswers(
    window: readonly ChatMessage[],
    confirmations: readonly ThreadConfirmation[]
): Array<string | undefined> {
    const answers: Array<string | undefined> = [];
    let openRequest = -1;
    for (const message of window) {
        if (message.role === 'user') {
            answers.push(undefined);
            openRequest = message.isCommandAction === true ? -1 : answers.length - 1;
            continue;
        }
        if (openRequest < 0 || !isOrdinaryAnswer(message, confirmations)) {
            continue;
        }
        answers[openRequest] = message.content;
    }
    return answers;
}

function isOpenProjectConfirmation(confirmation: ThreadConfirmation, sources: ThreadContextSources): boolean {
    return confirmation.approvalSnapshot.commandBatch?.authority.projectId === sources.projectId;
}

function publicMidiNoteEditArguments(payload: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!Array.isArray(payload.operations)) {
        return undefined;
    }
    const operations = payload.operations.map((operation: unknown) => {
        if (!isRecord(operation) || operation.type !== 'insert' || !isRecord(operation.note)) {
            return operation;
        }
        const { id: _assigned, ...note } = operation.note;
        return { type: 'insert', note };
    });
    const visible = { clipId: payload.clipId, operations };
    return isMidiNoteEditProposal(visible) ? visible : undefined;
}

function publicDeviceParameterArguments(payload: Record<string, unknown>): Record<string, unknown> | undefined {
    const { deviceId, paramId, value } = payload;
    if (typeof deviceId !== 'string' || typeof paramId !== 'string' || typeof value !== 'number') {
        return undefined;
    }
    return { deviceId, paramId, value };
}

function publicCommandArguments(type: string, payload: Record<string, unknown>): Record<string, unknown> | undefined {
    switch (type) {
        case 'editMidiNotes':
            return publicMidiNoteEditArguments(payload);
        case 'setDeviceParameter':
            return publicDeviceParameterArguments(payload);
        default:
            return payload;
    }
}

function interpretationForRun(
    run: ThreadRun | undefined,
    authorityIds: readonly string[] | undefined
): { creativeInterpretation?: string } {
    const interpretation = readPublicCreativeInterpretation(
        run?.plan?.applicationToolReceipts ?? [],
        authorityIds ?? []
    );
    return interpretation === null ? {} : { creativeInterpretation: interpretation };
}

function commandsOfSnapshot(snapshot: ThreadConfirmation['approvalSnapshot']): ThreadCommand[] {
    return snapshot.actions.map((action, index) => {
        const command: ThreadCommand = { name: action.type, label: snapshot.actionLabels[index] ?? action.type };
        if (isRecord(action.payload)) {
            const args = publicCommandArguments(action.type, action.payload);
            if (args !== undefined) {
                command.arguments = args;
            }
            if (action.type === 'setDeviceParameter' && typeof action.payload.expectedTrackId === 'string') {
                command.targetTrackId = action.payload.expectedTrackId;
            }
        }
        return command;
    });
}

function deltasOfPreview(preview: MeasuredPreview | undefined): ThreadMeasuredDelta[] {
    const deltas: ThreadMeasuredDelta[] = [];
    for (const target of preview?.targets ?? []) {
        for (const [metric, delta] of Object.entries(target.deltas)) {
            if (delta?.status === 'compared') {
                deltas.push({ targetId: target.targetId, metric, delta: delta.delta, unit: delta.unit });
            }
        }
    }
    return deltas;
}

/**
 * Whether one batch's change is still in the project, read from the undo history alone: its
 * group in `past` only means standing, in `future` only means undone. A panel revert moves the
 * entries to `future` like an undo does, so its flag adds nothing, and the flag is never cleared
 * by a redo. Everything else is unknown: a group split across both (a partial undo or revert), a
 * group in neither (a later edit emptied `future`, the size cap or a cleared history dropped
 * `past`), and a batch with no revert group, whose entries the history never holds by group.
 */
export function readThreadCommitStanding(
    receipt: AgentRunReceipt,
    sources: Pick<ThreadContextSources, 'pastGroupIds' | 'futureGroupIds'>
): ThreadCommitStanding {
    const groupId = receipt.revertGroupId;
    if (groupId === null) {
        return 'unknown';
    }
    const inPast = sources.pastGroupIds.has(groupId);
    const inFuture = sources.futureGroupIds.has(groupId);
    if (inPast && !inFuture) {
        return 'standing';
    }
    if (inFuture && !inPast) {
        return 'undone';
    }
    return 'unknown';
}

/**
 * Whether a confirmed batch only drove the runtime. Command runs a runtime action (play, stop, seek)
 * alone in its batch, so a batch whose executed actions are all runtime changed no project state.
 */
function isRuntimeOnly(confirmation: ThreadConfirmation): boolean {
    return (
        confirmation.executedActions.length > 0 &&
        confirmation.executedActions.every((action) => action.executionKind === 'runtime')
    );
}

/**
 * A confirmed batch's commit: the run's receipt for the very batch the confirmation records,
 * whatever status the confirmation settled in, since a batch that committed with effects still
 * pending settles as `failed` yet its change is in the project. Without that receipt the batch
 * committed nothing, and a runtime-only batch is receipted but changed no project state, so
 * neither is a commit and the thread reads on to an earlier one.
 */
function readConfirmedCommit(
    confirmation: ThreadConfirmation,
    sources: ThreadContextSources
): ThreadContext['lastCommit'] {
    if (
        !isOpenProjectConfirmation(confirmation, sources) ||
        confirmation.batchId === null ||
        isRuntimeOnly(confirmation)
    ) {
        return null;
    }
    const run = sources.runs.find((candidate) => candidate.runId === confirmation.runId);
    const receipt = run?.receipts.find((candidate) => candidate.workId === confirmation.batchId);
    if (receipt === undefined) {
        return null;
    }
    return {
        runId: confirmation.runId,
        batchId: confirmation.batchId,
        confirmationId: confirmation.id,
        ...interpretationForRun(run, confirmation.creativeAuthorityIds),
        receiptIds: [receipt.receiptIdentity],
        standing: readThreadCommitStanding(receipt, sources),
        commands: commandsOfSnapshot(confirmation.approvalSnapshot),
        measuredDeltas: deltasOfPreview(confirmation.approvalSnapshot.measuredPreview),
    };
}

/**
 * A direct commit's batch: the run's receipt for the very batch the message was stamped with once
 * that batch committed a project change. A runtime-only batch stamps no batch, so its message
 * reports nothing and the thread reads on to an earlier commit. A run can commit several batches
 * directly, each from its own message, so no other receipt of the run stands in for one. Its
 * commands are the ones the history recorded under its revert group.
 */
function readDirectCommit(message: ChatMessage, sources: ThreadContextSources): ThreadContext['lastCommit'] {
    const { agentRunId: runId, agentBatchId: batchId } = message;
    if (runId === undefined || batchId === undefined || message.projectId !== sources.projectId) {
        return null;
    }
    const run = sources.runs.find((candidate) => candidate.runId === runId);
    const receipt = run?.receipts.find((candidate) => candidate.workId === batchId);
    if (receipt === undefined) {
        return null;
    }
    const group = sources.actionGroups.find((candidate) => candidate.groupId === receipt.revertGroupId);
    return {
        runId,
        batchId,
        ...interpretationForRun(run, run?.creativeAuthorityIds),
        receiptIds: [receipt.receiptIdentity],
        standing: readThreadCommitStanding(receipt, sources),
        commands: (group?.actions ?? []).map((action) => ({ name: action.actionType, label: action.label })),
        measuredDeltas: [],
    };
}

/**
 * The commit a thread message reports, if it reports one. A message that carries confirmations
 * reports the batch of the one whose receipt its run holds; with no such receipt it reports none,
 * whatever receipts the run holds for other batches. A message without one reports the batch it
 * committed directly, if it was stamped with one.
 */
export function readCommitAt(message: ChatMessage, sources: ThreadContextSources): ThreadContext['lastCommit'] {
    const confirmations = sources.confirmations.filter((candidate) => candidate.assistantMessageId === message.id);
    if (confirmations.length === 0) {
        return readDirectCommit(message, sources);
    }
    for (const confirmation of confirmations) {
        const commit = readConfirmedCommit(confirmation, sources);
        if (commit !== null) {
            return commit;
        }
    }
    return null;
}

function readPendingProposal(
    window: readonly ChatMessage[],
    sources: ThreadContextSources
): ThreadContext['pendingProposal'] {
    for (const message of [...window].reverse()) {
        const pending = sources.confirmations.find(
            (candidate) =>
                candidate.assistantMessageId === message.id &&
                candidate.status === 'proposed' &&
                candidate.supersededBy === null &&
                isOpenProjectConfirmation(candidate, sources)
        );
        if (pending !== undefined) {
            return {
                runId: pending.runId,
                confirmationId: pending.id,
                batchPosition: pending.approvalSnapshot.batchPosition ?? null,
                ...interpretationForRun(
                    sources.runs.find((run) => run.runId === pending.runId),
                    pending.creativeAuthorityIds
                ),
                commands: commandsOfSnapshot(pending.approvalSnapshot).map((command, index) => {
                    const row = pending.pendingCreationRows?.find((entry) => entry.index === index);
                    return row === undefined ? command : { ...command, commandId: row.commandId };
                }),
            };
        }
    }
    return null;
}

function readLastCancelled(
    window: readonly ChatMessage[],
    sources: ThreadContextSources
): ThreadContext['lastCancelled'] {
    for (const message of [...window].reverse()) {
        const cancelled = sources.confirmations.find(
            (candidate) =>
                candidate.assistantMessageId === message.id &&
                candidate.status === 'cancelled' &&
                candidate.supersededBy === null &&
                candidate.batchId !== null &&
                !sources.runs
                    .find((run) => run.runId === candidate.runId)
                    ?.receipts.some((receipt) => receipt.workId === candidate.batchId) &&
                isOpenProjectConfirmation(candidate, sources)
        );
        if (cancelled !== undefined && cancelled.batchId !== null) {
            return {
                runId: cancelled.runId,
                confirmationId: cancelled.id,
                batchId: cancelled.batchId,
                ...interpretationForRun(
                    sources.runs.find((run) => run.runId === cancelled.runId),
                    cancelled.creativeAuthorityIds
                ),
                commands: commandsOfSnapshot(cancelled.approvalSnapshot),
            };
        }
    }
    return null;
}

function readLastCommit(window: readonly ChatMessage[], sources: ThreadContextSources): ThreadContext['lastCommit'] {
    for (const message of [...window].reverse()) {
        const commit = readCommitAt(message, sources);
        if (commit !== null) {
            return commit;
        }
    }
    return null;
}

/**
 * What the chat thread holds for the request about to be planned, read from the thread's messages,
 * the pending confirmations, the agent runs, the AI action history and the undo history, for the
 * open project only. The request being planned is not yet in the thread, so every request returned
 * is an earlier one. A question-and-answer thread with no pending proposal, commit or cancellation
 * carries its earlier answers beside its requests; a thread with none of those has no state, and
 * returns `null`.
 */
export function buildThreadContext(sources: ThreadContextSources): ThreadContext | null {
    const window = readThreadWindow(sources.messages);
    const pendingProposal = readPendingProposal(window, sources);
    const lastCommit = readLastCommit(window, sources);
    const lastCancelled = readLastCancelled(window, sources);
    const requests = window.filter((message) => message.role === 'user').map((message) => message.content);
    if (pendingProposal === null && lastCommit === null && lastCancelled === null) {
        const answers = readQuestionAnswers(window, sources.confirmations);
        if (!answers.some((answer) => answer !== undefined)) {
            return null;
        }
        return { requests, answers, pendingProposal: null, lastCommit: null };
    }
    const thread: ThreadContext = {
        requests,
        pendingProposal,
        lastCommit,
    };
    if (lastCancelled !== null) {
        thread.lastCancelled = lastCancelled;
    }
    return thread;
}
