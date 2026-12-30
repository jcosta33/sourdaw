import { type UndoHistoryStoreState } from '#/modules/Command/stores';

import { type AiActionGroup } from '../stores/aiActionHistoryStore';
import { readCommitAt, type ThreadContextSources } from '../transformers/buildThreadContext';
import { summarizeCommittedChanges } from '../transformers/summarizeCommittedChanges';

import { assembleThreadContextSources } from './assembleThreadContextSources';
import { describeCommittedChange } from './describeCommittedChange';

type AssembleInput = Parameters<typeof assembleThreadContextSources>[0];

type SelectChatChangeLinesInput = Omit<AssembleInput, 'actionGroups' | 'history'> & {
    actionGroups: readonly AiActionGroup[];
    history: UndoHistoryStoreState;
    tracks: Parameters<typeof describeCommittedChange>[1];
};

type Commit = NonNullable<ReturnType<typeof readCommitAt>>;

/** What a reply that changed the project says about that change, by whether the change is still in it. */
type ChatChangeLine =
    | {
          state: 'applied';
          summary: string;
          changes: ReadonlyArray<{ id: string; text: string }>;
          /** The AI history group its Undo takes back, when the history still lists one. */
          group: AiActionGroup | null;
      }
    | { state: 'undone' }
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
    const changes = input.history.past
        .filter((entry) => entry.groupId === groupId)
        .map((entry) => ({ id: entry.id, text: describeCommittedChange(entry, input.tracks) }));
    return {
        state: 'applied',
        summary: summarizeCommittedChanges(changes.map((change) => change.text), commit.commands.length),
        changes,
        group: input.actionGroups.find((candidate) => candidate.groupId === groupId) ?? null,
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
