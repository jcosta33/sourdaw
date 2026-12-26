import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../models/AgentRun';

/**
 * Whether the model stated target ranges that leave an added note out. The application then keeps
 * those ranges for the chat's scope comparison to refuse, because nothing else in the chat stops a
 * note outside the beats a request names. No ranges stated hides nothing. Note beats are the ones the command states.
 */
export function hasAddedNoteOutsideRanges(
    actions: readonly AppAction[],
    statedRanges: AgentRunScope['targetRanges']
): boolean {
    if (statedRanges.length === 0) {
        return false;
    }
    return actions.some(
        (action) =>
            action.type === 'addNotes' &&
            action.payload.notes.some(
                (note) =>
                    !statedRanges.some((range) => note.startBeat >= range.startBeat && note.startBeat <= range.endBeat)
            )
    );
}
