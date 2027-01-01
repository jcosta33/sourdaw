import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { type ActionHistoryState } from '#/modules/CrdtDocument/stores';

import { type AiActionGroup } from '../stores/aiActionHistoryStore';
import { readCommitAt } from '../transformers/buildThreadContext';

import { assembleThreadContextSources } from './assembleThreadContextSources';

type AssembleInput = Parameters<typeof assembleThreadContextSources>[0];

type SelectChatCommitsInput = Omit<AssembleInput, 'actionGroups' | 'history'> & {
    actionGroups: readonly AiActionGroup[];
    history: UndoHistoryStoreState;
    actionHistory: ActionHistoryState['entries'];
    /** Undone changes the undo history has dropped this session, by revert group. */
    discardedUndos: ReadonlyMap<string, readonly HistoryEntry[]>;
};

type Commit = NonNullable<ReturnType<typeof readCommitAt>>;
type HistoryEntry = UndoHistoryStoreState['past'][number];

/** A reply's change as the histories alone tell it, before the song is read. */
export type ChatCommit =
    | {
          state: 'applied';
          /** The change's undo entries, in the order its commands ran. */
          entries: readonly HistoryEntry[];
          commandCount: number;
          group: AiActionGroup;
      }
    | { state: 'undone'; entries: readonly HistoryEntry[]; commandCount: number }
    | { state: 'altered' }
    /** The undo history still holds entries of the change, but not in a way one Undo can take back. */
    | { state: 'unpaired' }
    | { state: 'unlisted' };

/**
 * Whether a change the undo history holds under no group may be one it recorded without any. A command
 * that runs alone by rule is recorded so, and only its action history row says it. With that row gone, a
 * lone command cannot be told from one whose entry has left the history.
 */
function mayBeRecordedUngrouped(commandIds: readonly string[], rows: ActionHistoryState['entries']): boolean {
    const [commandId, ...others] = commandIds;
    if (commandId === undefined || others.length > 0) {
        return false;
    }
    const row = rows.find((candidate) => candidate.id === commandId);
    return row?.groupId === undefined;
}

/** A change the undo history does not hold on one side as one group. */
function readUnknownStanding(
    commandIds: readonly string[] | undefined,
    groupId: string | null,
    input: SelectChatCommitsInput
): ChatCommit | null {
    if (commandIds !== undefined && mayBeRecordedUngrouped(commandIds, input.actionHistory)) {
        return null;
    }
    const listed = [...input.history.past, ...input.history.future];
    if (listed.some((entry) => entry.groupId === groupId)) {
        return { state: 'unpaired' };
    }
    return { state: 'unlisted' };
}

/** A change whose group the undo history holds applied. */
function readStandingCommit(groupId: string | null, commandCount: number, input: SelectChatCommitsInput): ChatCommit {
    const entries = input.history.past.filter((entry) => entry.groupId === groupId);

    // Only a change's history rows say one was reverted from there, and they keep saying it after that
    // revert is itself undone. With a row reverted, or rows and undo entries that do not pair up, the line
    // cannot tell whether the change stands.
    const rows = input.actionHistory.filter((row) => row.groupId === groupId);
    if (rows.length < entries.length) {
        return { state: 'unpaired' };
    }
    if (rows.length > entries.length) {
        return { state: 'unlisted' };
    }
    if (rows.some((row) => row.reverted)) {
        return { state: 'altered' };
    }
    // The line's Undo takes back the AI history's group, and that history drops its oldest groups.
    const group = input.actionGroups.find((candidate) => candidate.groupId === groupId);
    if (group === undefined) {
        return { state: 'unpaired' };
    }
    return { state: 'applied', entries, commandCount, group };
}

/** What the run records of a commit's batch: its commands' ids and the group that takes it back. */
function readRunRecord(commit: Commit, runs: SelectChatCommitsInput['runs']) {
    const run = runs.find((candidate) => candidate.runId === commit.runId);
    const receipt = run?.receipts.find((candidate) => candidate.workId === commit.batchId);
    const batch = run?.batches.find((candidate) => candidate.batchId === commit.batchId);
    return { commandIds: batch?.commandIds, groupId: receipt?.revertGroupId ?? null };
}

/** The entries of a change that is wholly undone: on the redo side, or dropped from there without a redo. */
function readUndoneEntries(
    standing: Commit['standing'],
    groupId: string | null,
    input: SelectChatCommitsInput
): readonly HistoryEntry[] | undefined {
    if (standing === 'undone') {
        return input.history.future.filter((entry) => entry.groupId === groupId);
    }
    if (standing === 'unknown' && groupId !== null) {
        return input.discardedUndos.get(groupId);
    }
    return undefined;
}

/** `null` where the reply says nothing of its change. */
function readCommit(commit: Commit, input: SelectChatCommitsInput): ChatCommit | null {
    const { commandIds, groupId } = readRunRecord(commit, input.runs);

    const undoneEntries = readUndoneEntries(commit.standing, groupId, input);
    if (undoneEntries !== undefined) {
        // A direct commit takes its commands from the AI history, which can be cleared.
        const commandCount = commit.commands.length > 0 ? commit.commands.length : undoneEntries.length;
        return { state: 'undone', entries: undoneEntries, commandCount };
    }
    if (commit.standing === 'unknown') {
        return readUnknownStanding(commandIds, groupId, input);
    }
    return readStandingCommit(groupId, commit.commands.length, input);
}

/**
 * The change of every message that reports a commit, by message id. Every input is a value the caller
 * read, so a cached call is never older than what it was given.
 */
export function selectChatCommits(input: SelectChatCommitsInput): ReadonlyMap<string, ChatCommit> {
    const sources = assembleThreadContextSources(input);
    const commits = new Map<string, ChatCommit>();
    for (const message of input.messages) {
        const commit = readCommitAt(message, sources);
        if (commit === null) {
            continue;
        }
        const read = readCommit(commit, input);
        if (read !== null) {
            commits.set(message.id, read);
        }
    }
    return commits;
}
