import { type trackStore } from '#/modules/Arrangement/stores';

import { type AiActionGroup } from '../stores/aiActionHistoryStore';
import { type ChangeText, summarizeCommittedChanges } from '../transformers/summarizeCommittedChanges';

import { describeCommittedChange } from './describeCommittedChange';
import { isMixChangedSince } from './isMixChangedSince';
import { type ChatCommit } from './selectChatCommits';

type Tracks = NonNullable<typeof trackStore.value>['tracks'];

export const MAX_LISTED_CHANGES = 6;

/** What a reply that changed the project says about that change, by whether the change is still in it. */
type ChatChangeLine =
    | {
          state: 'applied';
          summary: ChangeText;
          changes: ReadonlyArray<{ id: string; text: ChangeText }>;
          /** The AI history group its Undo takes back, when the history still lists one. */
          group: AiActionGroup | null;
          /** Whether a level, pan, mute or solo no longer holds what this change left. */
          changedSince: boolean;
          /** Whether the line says everything a plain apply report says. */
          saysReport: boolean;
      }
    | {
          state: 'undone';
          /** Whether a level, pan, mute or solo no longer holds what the undo put back. */
          changedSince: boolean;
          saysReport: boolean;
      }
    /** A row of the change was reverted from the action history. */
    | { state: 'altered' }
    | { state: 'unlisted' };

function readLine(commit: ChatCommit, tracks: Tracks): ChatChangeLine {
    if (commit.state === 'altered' || commit.state === 'unlisted') {
        return commit;
    }
    const changes = commit.entries.map((entry) => ({ id: entry.id, text: describeCommittedChange(entry, tracks) }));
    const listsEveryCommand = changes.length === commit.commandCount && changes.length <= MAX_LISTED_CHANGES;
    const saysReport = listsEveryCommand && changes.every((change) => change.text.statesValue);
    if (commit.state === 'undone') {
        const changedSince = isMixChangedSince(commit.entries, 'restored', tracks);
        return { state: 'undone', changedSince, saysReport };
    }
    return {
        state: 'applied',
        summary: summarizeCommittedChanges(
            changes.map((change) => change.text),
            commit.commandCount
        ),
        changes,
        group: commit.group,
        changedSince: isMixChangedSince(commit.entries, 'left', tracks),
        saysReport,
    };
}

/** The change line of every commit, read against the tracks the song holds now. */
export function selectChatChangeLines(
    commits: ReadonlyMap<string, ChatCommit>,
    tracks: Tracks
): ReadonlyMap<string, ChatChangeLine> {
    const lines = new Map<string, ChatChangeLine>();
    for (const [messageId, commit] of commits) {
        lines.set(messageId, readLine(commit, tracks));
    }
    return lines;
}
