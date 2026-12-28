/**
 * The user requests a thread reaches back over: the window opens at the oldest of the thread's
 * most recent requests this many, and a pending proposal or a commit is thread state only while
 * the message that carries it is inside that window.
 */
export const THREAD_CONTEXT_MAX_TURNS = 16;

/** Each earlier turn's text — the user's question and the assistant's answer — is bounded like every other imported string. */
export const MAX_THREAD_REQUEST_LENGTH = 512;

/**
 * The UTF-8 bytes the serialized `thread_context` section may take, per message profile. Each is
 * part of its message's budget, never an addition to it. The hosted message carries its receipt and
 * capability evidence at 8,192 characters each, and the thread sits beside them at twice that. The
 * local share is what the window of the Pro local model, the only one that plans, has left, less a few hundred tokens of
 * headroom for project context that grows with the catalogue, when a five-track project with a VCA
 * group and a metronome level has taken its receipt turn at the evidence ceiling and the reply
 * reserve: the local budget never charges a text more than a token a byte, so a section at this cap
 * still fits however identifier-dense it is.
 */
export const THREAD_CONTEXT_MAX_BYTES = { hosted: 16_384, local: 5_120 } as const;

/**
 * One command of a proposal or commit, as the thread states it: its name, the label the approval
 * card showed for it, which is the proposal's summary line for that command, and its arguments
 * when the thread still holds them.
 */
export type ThreadCommand = {
    name: string;
    label: string;
    commandId?: string;
    /** A recorded owner of the command's target, as historical reference evidence. */
    targetTrackId?: string;
    arguments?: Record<string, unknown>;
    /** Set when the arguments did not fit the section's cap and the command is stated by name and label alone. */
    argumentsOmitted?: true;
};

/**
 * The longest value `command.batch.propose` accepts for `refines`. A confirmation id is the
 * application's own `prompt-confirmation-<uuid>`, well inside it.
 */
export const PROPOSAL_REFINES_MAX_LENGTH = 128;
export const PENDING_CREATION_COMMAND_ID_MAX_LENGTH = 256;

/** One `preview − baseline` figure a measured preview of the committed batch reported. */
export type ThreadMeasuredDelta = {
    targetId: string;
    metric: string;
    delta: number;
    unit: string;
};

/**
 * Whether a committed batch's change is still in the project, as the undo history can tell:
 * `standing` while its revert group's entries are in `past` (whatever a panel revert flag says),
 * `undone` while they are in `future` or a panel revert retired them and `past` no longer holds
 * them, and `unknown` when the history holds them in neither — a cleared redo stack after a later
 * edit, entries the size cap pushed out, or a batch whose entries carry no group.
 */
export const THREAD_COMMIT_STANDINGS = ['standing', 'undone', 'unknown'] as const;
export type ThreadCommitStanding = (typeof THREAD_COMMIT_STANDINGS)[number];

/**
 * What a chat thread holds when a new request is planned: its earlier requests, oldest first, the
 * proposal still waiting for the user, and the last run of the thread that committed. It exists
 * while a proposal is pending, a commit or cancellation sits inside the window, or an earlier
 * question has an answer; a thread with none of those has no state for the planner.
 */
export type ThreadContext = {
    requests: string[];
    /**
     * The assistant's ordinary answer to the request at the same index, present only for a
     * question-and-answer thread with no pending proposal, commit or cancellation. Absent from
     * every other thread, so those carry exactly the state they always did.
     */
    answers?: ReadonlyArray<string | undefined>;
    pendingProposal: {
        runId: string;
        /**
         * The pending card's own confirmation id, which a refining proposal names in `refines`. The
         * run id cannot stand in for it: a re-preview keeps its run, and a schedule's batches share one.
         */
        confirmationId: string;
        /** Where the card sits in a multi-batch schedule, which no refinement may replace; `null` for a single batch. */
        batchPosition: { index: number; total: number } | null;
        creativeInterpretation?: string;
        commands: ThreadCommand[];
    } | null;
    lastCommit: {
        runId: string;
        batchId?: string;
        confirmationId?: string;
        creativeInterpretation?: string;
        receiptIds: string[];
        standing: ThreadCommitStanding;
        /** Reload history can inform planning but cannot start a last-commit command. */
        restoredFromSession?: true;
        commands: ThreadCommand[];
        measuredDeltas: ThreadMeasuredDelta[];
    } | null;
    lastCancelled?: {
        runId: string;
        confirmationId: string;
        batchId: string;
        creativeInterpretation?: string;
        commands: ThreadCommand[];
    } | null;
};

/** What one profile's `thread_context` section kept and left out: counts and bytes, never thread text. */
export type ThreadContextEvidence = {
    requestCount: number;
    omittedRequestCount: number;
    pendingProposal: boolean;
    pendingCommandCount: number;
    omittedPendingCommandCount: number;
    lastCommit: boolean;
    /** The last commit's standing, or `null` when the thread has no commit. */
    commitStanding: ThreadCommitStanding | null;
    committedCommandCount: number;
    omittedCommittedCommandCount: number;
    measuredDeltaCount: number;
    omittedMeasuredDeltaCount: number;
    bytes: number;
};
