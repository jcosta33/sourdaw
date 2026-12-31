import { type AiActionGroup } from '../stores/aiActionHistoryStore';
import { type ChangeText, summarizeCommittedChanges } from '../transformers/summarizeCommittedChanges';

import { describeCommittedChange } from './describeCommittedChange';
import { isMixChangedSince, type SongMix } from './isMixChangedSince';
import { type ChatCommit } from './selectChatCommits';

export const MAX_LISTED_CHANGES = 6;

/** What a reply that changed the project says about that change, by whether the change is still in it. */
type ChatChangeLine =
    | {
          state: 'applied';
          summary: ChangeText;
          changes: ReadonlyArray<{ id: string; text: ChangeText }>;
          /** The AI history group its Undo takes back. */
          group: AiActionGroup;
          /** Whether a level, pan, mute, solo or send no longer holds what this change left. */
          changedSince: boolean;
          /** Whether the line says everything a plain apply report says. */
          saysReport: boolean;
      }
    | { state: 'undone'; saysReport: boolean }
    /** A row of the change was reverted from the action history. */
    | { state: 'altered' }
    | { state: 'unpaired' }
    | { state: 'unlisted' };

function readLine(commit: ChatCommit, song: SongMix): ChatChangeLine {
    if (commit.state === 'altered' || commit.state === 'unpaired' || commit.state === 'unlisted') {
        return commit;
    }
    const changes = commit.entries.map((entry) => ({
        id: entry.id,
        text: describeCommittedChange(entry, song.tracks),
    }));
    const listsEveryCommand = changes.length === commit.commandCount && changes.length <= MAX_LISTED_CHANGES;
    if (commit.state === 'undone') {
        // An undone line states no value, so a track or bus gone since does not bring the report back.
        const saidAll = changes.every(({ text }) => text.statesValue || text.unnamed === true);
        return { state: 'undone', saysReport: listsEveryCommand && saidAll };
    }
    const saysReport = listsEveryCommand && changes.every((change) => change.text.statesValue);
    return {
        state: 'applied',
        summary: summarizeCommittedChanges(
            changes.map((change) => change.text),
            commit.commandCount
        ),
        changes,
        group: commit.group,
        changedSince: isMixChangedSince(commit.entries, song),
        saysReport,
    };
}

/** The change line of every commit, read against the mix the song holds now. */
export function selectChatChangeLines(
    commits: ReadonlyMap<string, ChatCommit>,
    song: SongMix
): ReadonlyMap<string, ChatChangeLine> {
    const lines = new Map<string, ChatChangeLine>();
    for (const [messageId, commit] of commits) {
        lines.set(messageId, readLine(commit, song));
    }
    return lines;
}
