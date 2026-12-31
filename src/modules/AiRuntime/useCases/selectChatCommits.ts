import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { type ActionHistoryState } from '#/modules/CrdtDocument/stores';

import { type AiActionGroup } from '../stores/aiActionHistoryStore';
import { readCommitAt, type ThreadContextSources } from '../transformers/buildThreadContext';

import { assembleThreadContextSources } from './assembleThreadContextSources';

type AssembleInput = Parameters<typeof assembleThreadContextSources>[0];

type SelectChatCommitsInput = Omit<AssembleInput, 'actionGroups' | 'history'> & {
    actionGroups: readonly AiActionGroup[];
    history: UndoHistoryStoreState;
    actionHistory: ActionHistoryState['entries'];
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
          group: AiActionGroup | null;
      }
    | { state: 'undone'; entries: readonly HistoryEntry[]; commandCount: number }
    | { state: 'altered' }
    | { state: 'unlisted' };

function readCommit(commit: Commit, sources: ThreadContextSources, input: SelectChatCommitsInput): ChatCommit {
    if (commit.standing === 'unknown') {
        return { state: 'unlisted' };
    }
    const run = sources.runs.find((candidate) => candidate.runId === commit.runId);
    const receipt = run?.receipts.find((candidate) => candidate.workId === commit.batchId);
    const groupId = receipt?.revertGroupId ?? null;
    const commandCount = commit.commands.length;
    if (commit.standing === 'undone') {
        const undoneEntries = input.history.future.filter((entry) => entry.groupId === groupId);
        return { state: 'undone', entries: undoneEntries, commandCount };
    }
    const entries = input.history.past.filter((entry) => entry.groupId === groupId);

    // Only a change's history rows say one was reverted from there, and they keep saying it after that
    // revert is itself undone. With a row reverted, or rows and undo entries that do not pair up, the line
    // cannot tell whether the change stands.
    const rows = input.actionHistory.filter((row) => row.groupId === groupId);
    if (rows.length !== entries.length) {
        return { state: 'unlisted' };
    }
    if (rows.some((row) => row.reverted)) {
        return { state: 'altered' };
    }
    const group = input.actionGroups.find((candidate) => candidate.groupId === groupId) ?? null;
    return { state: 'applied', entries, commandCount, group };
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
        if (commit !== null) {
            commits.set(message.id, readCommit(commit, sources, input));
        }
    }
    return commits;
}
