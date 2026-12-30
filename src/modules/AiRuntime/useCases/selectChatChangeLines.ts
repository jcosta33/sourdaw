import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { type ActionHistoryState } from '#/modules/CrdtDocument/stores';

import { type AiActionGroup } from '../stores/aiActionHistoryStore';
import { readCommitAt, type ThreadContextSources } from '../transformers/buildThreadContext';
import { type ChangeText, summarizeCommittedChanges } from '../transformers/summarizeCommittedChanges';

import { assembleThreadContextSources } from './assembleThreadContextSources';
import { describeCommittedChange } from './describeCommittedChange';

type AssembleInput = Parameters<typeof assembleThreadContextSources>[0];

type SelectChatChangeLinesInput = Omit<AssembleInput, 'actionGroups' | 'history'> & {
    actionGroups: readonly AiActionGroup[];
    history: UndoHistoryStoreState;
    actionHistory: ActionHistoryState['entries'];
    tracks: Parameters<typeof describeCommittedChange>[1];
};

type Commit = NonNullable<ReturnType<typeof readCommitAt>>;

export const MAX_LISTED_CHANGES = 6;

/** What a reply that changed the project says about that change, by whether the change is still in it. */
type ChatChangeLine =
    | {
          state: 'applied';
          summary: ChangeText;
          changes: ReadonlyArray<{ id: string; text: ChangeText }>;
          /** The AI history group its Undo takes back, when the history still lists one. */
          group: AiActionGroup | null;
          /** Whether the line says everything a plain apply report says. */
          saysReport: boolean;
      }
    | { state: 'undone' }
    | { state: 'reverted' }
    | { state: 'partly-reverted' }
    | { state: 'unlisted' };

function readLine(commit: Commit, sources: ThreadContextSources, input: SelectChatChangeLinesInput): ChatChangeLine {
    if (commit.standing === 'undone') {
        return { state: 'undone' };
    }
    if (commit.standing === 'unknown') {
        return { state: 'unlisted' };
    }
    const run = sources.runs.find((candidate) => candidate.runId === commit.runId);
    const receipt = run?.receipts.find((candidate) => candidate.workId === commit.batchId);
    const groupId = receipt?.revertGroupId ?? null;
    const entries = input.history.past.filter((entry) => entry.groupId === groupId);

    // A change reverted from its history row stays in the undo history and only the row says so.
    // With a row cleared or capped away, the line cannot tell whether the change still stands.
    const rows = input.actionHistory.filter((row) => row.groupId === groupId);
    if (rows.length < entries.length) {
        return { state: 'unlisted' };
    }
    const revertedCount = rows.filter((row) => row.reverted).length;
    if (revertedCount > 0) {
        return { state: revertedCount < entries.length ? 'partly-reverted' : 'reverted' };
    }

    const changes = entries.map((entry) => ({ id: entry.id, text: describeCommittedChange(entry, input.tracks) }));
    const listsEveryCommand = changes.length === commit.commands.length && changes.length <= MAX_LISTED_CHANGES;
    return {
        state: 'applied',
        summary: summarizeCommittedChanges(changes.map((change) => change.text), commit.commands.length),
        changes,
        group: input.actionGroups.find((candidate) => candidate.groupId === groupId) ?? null,
        saysReport: listsEveryCommand && changes.every((change) => change.text.statesValue),
    };
}

/**
 * The change line of every message that reports a commit, by message id. Every input is a value the
 * caller read, so a cached call is never older than what it was given.
 */
export function selectChatChangeLines(input: SelectChatChangeLinesInput): ReadonlyMap<string, ChatChangeLine> {
    const sources = assembleThreadContextSources(input);
    const lines = new Map<string, ChatChangeLine>();
    for (const message of input.messages) {
        const commit = readCommitAt(message, sources);
        if (commit !== null) {
            lines.set(message.id, readLine(commit, sources, input));
        }
    }
    return lines;
}
